# Third-party notices

Cairn is licensed under the Apache License, Version 2.0 (see `LICENSE`).

This product includes software derived from Rakazo, Apache License 2.0:
the desktop command guard formerly in apps/daemon/src/computer/guard*.ts and its tests, both removed
from the tree, were ported from packages/adapters/src/desktop-command-guard.ts, desktop-guard-heredoc.ts,
desktop-guard-quoted.ts and desktop-guard-words.ts; the host computer's command deadlines and
environment allowlist followed host-computer-protocol.ts and sandbox-command-environment.ts. The
host-screen action vocabulary and accessibility row format formerly in
apps/daemon/src/computer/host-screen*.ts, both removed from the tree, were adapted from
packages/adapters/src/agent-desktop-host-screen.ts.

The shell tokenizer formerly in apps/daemon/src/computer/guard-shell-parse.ts, removed from the tree,
was a TypeScript port of the parse
function of shell-quote (https://github.com/ljharb/shell-quote), MIT License, Copyright (c) 2013 James Halliday.

Every Cairn Runner downloads the agent-desktop 1.4.0 command-line tool
(https://github.com/vercel-labs/agent-desktop), Apache License 2.0, as an unmodified release archive
from its GitHub release page, verifies its pinned sha256 and installs it in the Runner's tools folder;
the license ships beside the binary in the archive.
The repository has no NOTICE file.
