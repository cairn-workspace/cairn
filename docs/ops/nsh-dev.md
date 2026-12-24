# Cairn Dev

`node scripts/dev/nsh-dev.mjs start|stop|status` runs the server and the native client of one worktree on this Mac. Both reload when their source changes.

- **Separate from the released app**: Cairn Dev has its own id (`dev.cairn.nsh.dev`), sign-in, cache and server. Its data stays in `~/.cairn-dev`. Never point it at the released app's data or at production.
- **One worktree runs it**: `status` names the worktree. Work in your own worktree, run its focused tests, then merge the finished piece into the running one. Do not start a second copy.
- **Client source**: after a change the window shows "Update ready"; press Reload to see it. A change to `native/` rebuilds the app and starts it again.
- **A failed build** opens an empty window titled Cairn Dev beside the client. The reason is in `~/.cairn-dev/client.log`.
- **First start** compiles the native host and takes several minutes.
