# Patches

Any `*.patch` file in this directory is applied with `git apply`, in name order, after the
`build-mago-lsp` workflow merges the upstream `next-server` branch onto a Mago release tag.

Add one only when a new Mago release no longer compiles with that branch, and delete it once
upstream catches up. There are currently none.
