import { type ChildProcess, execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
    CloseAction,
    type CloseHandlerResult,
    ErrorAction,
    type ErrorHandler,
    type ErrorHandlerResult,
    LanguageClient,
    type LanguageClientOptions,
    type Location,
    type Message,
    type Position,
    RevealOutputChannelOn,
    type ServerOptions,
} from 'vscode-languageclient/node';

import type { LoggingService } from './LoggingService';
import { ServerStatus, type StatusBar } from './StatusBar';

// Candidates checked in order when executablePath is the default "mago".
// vendor/bin/mago-lsp is installed by the clearlyip/mago-lsp Composer package.
const VENDOR_CANDIDATES = ['vendor/bin/mago-lsp', 'vendor/bin/mago-lsp.exe'];

function parseTomlStringArray(content: string, section: string, key: string): string[] {
    const sectionMatch = content.match(new RegExp(`\\[${section}\\]([\\s\\S]*?)(?=\\n\\[|$)`));
    if (!sectionMatch) return [];
    const arrayMatch = sectionMatch[1].match(new RegExp(`\\b${key}\\s*=\\s*\\[([^\\]]*)\\]`));
    if (!arrayMatch) return [];
    return [...arrayMatch[1].matchAll(/"([^"]*)"/g)].map((m) => m[1]);
}

async function readMagoSourceConfig(configFilePath: string): Promise<{ paths: string[]; excludes: string[] }> {
    try {
        const content = await fs.promises.readFile(configFilePath, 'utf-8');
        return {
            paths: parseTomlStringArray(content, 'source', 'paths'),
            excludes: parseTomlStringArray(content, 'source', 'excludes'),
        };
    } catch {
        return { paths: [], excludes: [] };
    }
}

function resolveMagoPath(configured: string, workspacePath: string): string {
    if (path.isAbsolute(configured)) {
        return configured;
    }

    // Auto-detect the Composer-installed LSP binary when the user hasn't
    // overridden the default executable name.
    if (configured === 'mago') {
        for (const candidate of VENDOR_CANDIDATES) {
            const vendorPath = path.join(workspacePath, candidate);
            if (fs.existsSync(vendorPath)) {
                return vendorPath;
            }
        }
    }

    // Allow explicit workspace-relative paths like "./bin/mago-lsp"
    const local = path.join(workspacePath, configured);
    if (fs.existsSync(local)) {
        return local;
    }

    return configured;
}

/**
 * The server's reference code lenses invoke VS Code's `editor.action.showReferences`, which only
 * accepts `vscode` class instances. The language client passes command arguments through as the raw
 * LSP JSON, so they have to be converted here.
 */
function convertShowReferencesLens(client: LanguageClient, lens: vscode.CodeLens): vscode.CodeLens {
    const command = lens.command;
    if (command?.command !== 'editor.action.showReferences' || command.arguments?.length !== 3) {
        return lens;
    }
    const [uri, position, locations] = command.arguments as [string, Position, Location[]];
    const converter = client.protocol2CodeConverter;
    lens.command = {
        ...command,
        arguments: [
            converter.asUri(uri),
            converter.asPosition(position),
            locations.map((location) => converter.asLocation(location)),
        ],
    };
    return lens;
}

function isMagoExecutable(execPath: string): boolean {
    try {
        fs.accessSync(execPath, fs.constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

/**
 * Returns true when the file at `execPath` is a PHP launcher script
 * (i.e. starts with "#!/usr/bin/env php"). The Composer-installed
 * vendor/bin/mago-lsp is such a script: on first invocation it downloads
 * the real binary before exec-ing into it, which can take well over 5 s.
 */
function isPhpLauncherScript(execPath: string): boolean {
    try {
        const buf = Buffer.alloc(20);
        const fd = fs.openSync(execPath, 'r');
        fs.readSync(fd, buf, 0, 20, 0);
        fs.closeSync(fd);
        return buf.toString('utf8').startsWith('#!/usr/bin/env php');
    } catch {
        return false;
    }
}

/**
 * Returns true when the binary at `execPath` supports the `language-server`
 * subcommand. The subcommand is gated behind the MAGO_EXPERIMENTAL_SERVER
 * environment variable and is intentionally hidden from `--help` output, so
 * we probe it directly: if `MAGO_EXPERIMENTAL_SERVER=1 mago language-server
 * --help` exits 0 the subcommand exists; a non-zero exit means it doesn't.
 *
 * `timeoutMs` defaults to 5 s for native binaries; callers should pass a
 * much larger value when the path is a PHP launcher that may need to download
 * the binary on first run.
 */
function hasLanguageServerSupport(execPath: string, timeoutMs = 5_000): Promise<boolean> {
    return new Promise((resolve) => {
        execFile(
            execPath,
            ['language-server', '--help'],
            { timeout: timeoutMs, env: { ...process.env, NO_COLOR: '1', MAGO_EXPERIMENTAL_SERVER: '1' } },
            (err) => {
                resolve(!err);
            },
        );
    });
}

class MagoErrorHandler implements ErrorHandler {
    private restartCount = 0;

    constructor(
        private readonly maxRestarts: number,
        private readonly logger: LoggingService,
        private readonly statusBar: StatusBar,
    ) {}

    error(_error: Error, _message: Message | undefined, count: number): ErrorHandlerResult {
        this.logger.logError(`Language server error (${count})`);
        if (count < 3) {
            return { action: ErrorAction.Continue };
        }
        return { action: ErrorAction.Shutdown };
    }

    closed(): CloseHandlerResult {
        this.restartCount++;
        if (this.restartCount <= this.maxRestarts) {
            this.logger.logWarn(`Language server closed, restarting (${this.restartCount}/${this.maxRestarts})`);
            this.statusBar.update(ServerStatus.Initializing, 'restarting');
            return { action: CloseAction.Restart };
        }
        this.logger.logError('Language server exceeded max restarts, giving up');
        this.statusBar.update(ServerStatus.Error, 'stopped');
        return { action: CloseAction.DoNotRestart };
    }
}

export class LanguageServer {
    private client: LanguageClient | null = null;
    private workspacePath: string;
    private starting = false;
    private disposed = false;
    // Every start/stop/restart runs through this chain so two lifecycle operations never overlap.
    // Overlapping restarts used to each create a LanguageClient, overwriting `this.client` and
    // orphaning the earlier ones: their servers kept running and their error handlers respawned them.
    private lifecycle: Promise<unknown> = Promise.resolve();
    private pendingRestart: Promise<boolean> | null = null;

    constructor(
        workspacePath: string,
        private readonly statusBar: StatusBar,
        private readonly logger: LoggingService,
    ) {
        this.workspacePath = workspacePath;
    }

    getWorkspacePath(): string {
        return this.workspacePath;
    }

    setWorkspacePath(p: string): void {
        this.workspacePath = p;
    }

    isStarting(): boolean {
        return this.starting;
    }

    private enqueue<T>(op: () => Promise<T>): Promise<T> {
        const run = this.lifecycle.then(op, op);
        this.lifecycle = run.catch(() => undefined);
        return run;
    }

    start(): Promise<boolean> {
        return this.enqueue(() => this.doStart());
    }

    private async doStart(): Promise<boolean> {
        if (this.disposed) {
            return false;
        }
        // Never leave a previous client behind when starting a new one.
        await this.doStop();

        const config = vscode.workspace.getConfiguration('mago');

        const configuredWorkspace = config.get<string>('workspace');
        const cwd = configuredWorkspace ? path.resolve(this.workspacePath, configuredWorkspace) : this.workspacePath;

        if (configuredWorkspace && !fs.existsSync(cwd)) {
            const msg = `mago.workspace path does not exist: ${cwd}`;
            this.logger.logError(msg);
            this.statusBar.update(ServerStatus.Error, 'invalid workspace');
            vscode.window.showErrorMessage(`Mago: ${msg}`, 'Open Settings').then((action) => {
                if (action === 'Open Settings') {
                    vscode.commands.executeCommand('workbench.action.openSettings', 'mago.workspace');
                }
            });
            return false;
        }

        const rawExec = config.get<string>('executablePath') || 'mago';

        const explicitConfigPath = config.get<string>('configPath');
        const resolvedConfigPath = explicitConfigPath
            ? path.resolve(cwd, explicitConfigPath)
            : path.join(cwd, 'mago.toml');

        if (!fs.existsSync(resolvedConfigPath)) {
            if (explicitConfigPath) {
                const msg = `mago.configPath file does not exist: ${resolvedConfigPath}`;
                this.logger.logError(msg);
                this.statusBar.update(ServerStatus.Error, 'config not found');
                vscode.window.showErrorMessage(`Mago: ${msg}`, 'Open Settings').then((action) => {
                    if (action === 'Open Settings') {
                        vscode.commands.executeCommand('workbench.action.openSettings', 'mago.configPath');
                    }
                });
            } else {
                this.logger.logInfo(`No mago.toml found in ${cwd}, language server will not start.`);
                this.statusBar.hide();
            }
            return false;
        }
        const execPath = resolveMagoPath(rawExec, this.workspacePath);

        if (!isMagoExecutable(execPath)) {
            const isDefault = rawExec === 'mago';
            if (isDefault) {
                this.logger.logInfo(`Mago executable not found at: ${execPath}, language server will not start.`);
                this.statusBar.update(ServerStatus.Stopped, 'not found');
            } else {
                this.logger.logError(
                    `Mago executable not found or not executable at: ${execPath}\nSet mago.executablePath to the correct path.`,
                );
                this.statusBar.update(ServerStatus.Error, 'not found');
                vscode.window
                    .showErrorMessage(
                        `Mago: executable not found at "${execPath}". Check mago.executablePath.`,
                        'Open Settings',
                    )
                    .then((action) => {
                        if (action === 'Open Settings') {
                            vscode.commands.executeCommand('workbench.action.openSettings', 'mago.executablePath');
                        }
                    });
            }
            return false;
        }

        const phpLauncher = isPhpLauncherScript(execPath);
        if (phpLauncher) {
            this.logger.logInfo(
                'Detected PHP launcher script — binary will be downloaded on first run. This may take a moment.',
            );
            this.statusBar.update(ServerStatus.Initializing, 'downloading...');
        }

        if (!(await hasLanguageServerSupport(execPath, phpLauncher ? 300_000 : 5_000))) {
            const msg =
                `The mago binary at "${execPath}" does not support the language-server subcommand. ` +
                `Install the LSP-enabled binary via Composer:\n` +
                `  composer require clearlyip/mago-lsp\n\n` +
                `Or download a pre-built binary with language-server support from the releases page.`;
            this.logger.logError(msg);
            this.statusBar.update(ServerStatus.Error, 'no language-server');
            vscode.window
                .showErrorMessage(`Mago: binary missing language-server support`, 'How to install', 'Open Settings')
                .then((action) => {
                    if (action === 'How to install') {
                        vscode.env.openExternal(
                            vscode.Uri.parse('https://github.com/clearlyip/mago-vscode-extension#prerequisites'),
                        );
                    } else if (action === 'Open Settings') {
                        vscode.commands.executeCommand('workbench.action.openSettings', 'mago.executablePath');
                    }
                });
            return false;
        }

        const args = this.buildServerArgs(config, cwd);
        this.logger.logInfo(`Starting mago language server: ${execPath} ${args.join(' ')}`);
        this.logger.logInfo(`Server working directory: ${cwd}`);

        const serverOptions: ServerOptions = () => this.spawnServer(execPath, args, cwd);

        const maxRestarts = config.get<number>('maxRestartCount') ?? 5;
        const errorHandler = new MagoErrorHandler(maxRestarts, this.logger, this.statusBar);

        const clientWorkspaceFolder: vscode.WorkspaceFolder | undefined = configuredWorkspace
            ? { uri: vscode.Uri.file(cwd), name: path.basename(cwd), index: 0 }
            : undefined;

        const watchBase = clientWorkspaceFolder?.uri ?? vscode.Uri.file(this.workspacePath);

        const { paths: sourcePaths, excludes: sourceExcludes } = await readMagoSourceConfig(resolvedConfigPath);
        // Paths wholly covered by an exclude are dead — skip them so the filter isn't overly permissive.
        const activePaths = sourcePaths.filter((p) => !sourceExcludes.some((ex) => p === ex || p.startsWith(`${ex}/`)));

        const isPathAllowed = (fsPath: string): boolean => {
            if (config.get<boolean>('disableFileFilter')) {
                return true;
            }
            if (
                sourceExcludes.some((ex) => {
                    const abs = path.join(cwd, ex);
                    this.logger.logDebug(`Checking active path: ${abs} against ${fsPath}`);
                    return fsPath === abs || fsPath.startsWith(abs);
                })
            ) {
                this.logger.logDebug(`Excluding ${fsPath} due to mago.toml source.excludes`);
                return false;
            }
            if (
                activePaths.length > 0 &&
                !activePaths.some((p) => {
                    const abs = path.join(cwd, p);
                    this.logger.logDebug(`Checking active path: ${abs} against ${fsPath}`);
                    return fsPath === abs || fsPath.startsWith(abs);
                })
            ) {
                this.logger.logDebug(`Excluding ${fsPath} due to mago.toml source.includes`);
                return false;
            }
            this.logger.logDebug(`Allowing ${fsPath}`);
            return true;
        };

        const clientOptions: LanguageClientOptions = {
            documentSelector: [{ scheme: 'file', language: 'php' }],
            workspaceFolder: clientWorkspaceFolder,
            synchronize: {
                fileEvents: [
                    vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(watchBase, '**/mago.toml')),
                    vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(watchBase, '**/composer.lock')),
                ],
            },
            outputChannel: this.logger,
            traceOutputChannel: this.logger,
            revealOutputChannelOn: RevealOutputChannelOn.Error,
            progressOnInitialization: true,
            errorHandler,
            initializationOptions: {
                configPath: config.get<string>('configPath') || undefined,
            },
            middleware: {
                provideCodeLenses: async (document, token, next) => {
                    const lenses = await next(document, token);
                    return lenses?.map((lens) => convertShowReferencesLens(client, lens));
                },
                resolveCodeLens: async (lens, token, next) => {
                    const resolved = await next(lens, token);
                    return resolved && convertShowReferencesLens(client, resolved);
                },
                didOpen: async (document, next) => {
                    if (isPathAllowed(document.uri.fsPath)) {
                        await next(document);
                    }
                },
                didChange: async (event, next) => {
                    if (isPathAllowed(event.document.uri.fsPath)) {
                        await next(event);
                    }
                },
                didSave: async (document, next) => {
                    if (isPathAllowed(document.uri.fsPath)) {
                        await next(document);
                    }
                },
                didClose: async (document, next) => {
                    if (isPathAllowed(document.uri.fsPath)) {
                        await next(document);
                    }
                },
                workspace: {
                    didChangeWatchedFile: async (event, next) => {
                        // Only filter PHP notifications; let mago.toml / composer.json through unconditionally.
                        if (!event.uri.endsWith('.php') || isPathAllowed(vscode.Uri.parse(event.uri).fsPath)) {
                            await next(event);
                        }
                    },
                },
            },
        };

        const client = new LanguageClient('mago', 'Mago Language Server', serverOptions, clientOptions);
        this.client = client;

        this.starting = true;
        this.statusBar.update(ServerStatus.Initializing, 'starting');

        try {
            await this.client.start();
            this.starting = false;
            this.statusBar.update(ServerStatus.Running, 'ready');
            this.logger.logInfo('Mago language server is ready');
            return true;
        } catch (err) {
            this.starting = false;
            this.statusBar.update(ServerStatus.Error, 'failed to start');
            this.logger.logError(`Failed to start language server: ${err}`);
            return false;
        }
    }

    stop(): Promise<void> {
        return this.enqueue(() => this.doStop());
    }

    private async doStop(): Promise<void> {
        const client = this.client;
        if (!client) {
            return;
        }
        // Drop the reference first so a failing or slow stop() cannot leave a stale client behind.
        this.client = null;
        this.logger.logInfo('Stopping Mago language server');
        this.statusBar.update(ServerStatus.Stopped, 'stopped');
        try {
            await client.stop();
        } catch (err) {
            this.logger.logWarn(`Language server did not stop cleanly: ${err}`);
        } finally {
            // Release the client even when stop() failed, so its error handler can no longer respawn the server.
            try {
                await client.dispose();
            } catch (err) {
                this.logger.logWarn(`Failed to dispose language client: ${err}`);
            }
        }
    }

    /**
     * Restart the server. Restarts requested while one is already queued share that queued run, so a
     * burst of triggers (file watcher events, editor switches) produces a single restart. A request
     * that arrives while a restart is executing queues one more, since its trigger may be newer.
     */
    restart(): Promise<boolean> {
        if (this.pendingRestart) {
            return this.pendingRestart;
        }
        const run = this.enqueue(async () => {
            this.pendingRestart = null;
            this.logger.logInfo('Restarting Mago language server');
            await this.doStop();
            return this.doStart();
        });
        this.pendingRestart = run;
        return run;
    }

    /** Stop the server for good: nothing queued behind this call may start it again. */
    async dispose(): Promise<void> {
        this.disposed = true;
        await this.stop();
    }

    getClient(): LanguageClient | null {
        return this.client;
    }

    private buildServerArgs(config: vscode.WorkspaceConfiguration, cwd: string): string[] {
        const globalArgs: string[] = [];

        const configPath = config.get<string>('configPath');
        if (configPath) {
            globalArgs.push('--config', path.resolve(cwd, configPath));
        }
        const phpVersion = config.get<string>('phpVersion');
        if (phpVersion) {
            globalArgs.push('--php-version', phpVersion);
        }
        const threads = config.get<number | null>('threads');
        if (threads != null) {
            globalArgs.push('--threads', String(threads));
        }
        if (config.get<boolean>('allowUnsupportedPhpVersion')) {
            globalArgs.push('--allow-unsupported-php-version');
        }
        if (config.get<boolean>('noVersionCheck')) {
            globalArgs.push('--no-version-check');
        }

        const subcommandArgs: string[] = ['language-server'];

        if (config.get<boolean>('noAnalyzer')) {
            subcommandArgs.push('--no-analyzer');
        }
        if (config.get<boolean>('noLinter')) {
            subcommandArgs.push('--no-linter');
        }
        if (config.get<boolean>('noFormatter')) {
            subcommandArgs.push('--no-formatter');
        }

        return [...globalArgs, ...subcommandArgs];
    }

    private spawnServer(execPath: string, args: string[], cwd: string): Promise<ChildProcess> {
        return new Promise<ChildProcess>((resolve, reject) => {
            const proc = spawn(execPath, args, {
                cwd,
                env: {
                    ...process.env,
                    NO_COLOR: '1',
                    MAGO_EXPERIMENTAL_SERVER: '1',
                },
            });

            proc.on('error', (err) => {
                this.logger.logError(`Failed to spawn mago: ${err.message}`);
                this.statusBar.update(ServerStatus.Error, 'spawn error');
                reject(err);
            });

            proc.stderr.on('data', (data: Buffer) => {
                this.logger.logDebug(`[server stderr] ${data.toString().trimEnd()}`);
            });

            proc.on('exit', (code, signal) => {
                const reason = signal ? `signal ${signal}` : `code ${code}`;
                this.logger.logInfo(`Mago server exited (${reason})`);
                this.statusBar.update(ServerStatus.Stopped, 'exited');
            });

            resolve(proc);
        });
    }
}
