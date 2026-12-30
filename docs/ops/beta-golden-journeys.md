# Beta Go/No-Go Verification & Golden Journeys

Before cutting a Beta release, all three verification pillars below must pass with zero mocks for Server, Runner, and CLI on the Golden Journeys.

## 1. Feature Map Click-Through E2E (Light + Dark)

Walk every registered page, sheet, popover, and menu entry in `apps/nsh/feature-map/map.ts` across both Light and Dark themes, asserting no crash, no dead button, and no `console.error` / runtime error, and emit a single pass/fail report mapped to each Feature Map ID:

```sh
node scripts/testing/nsh-feature-map.mjs e2e all --report .claude/verify-evidence/feature-map-e2e.json
```

Targeted subset or single-theme debugging:

```sh
node scripts/testing/nsh-feature-map.mjs e2e coordinator settings-general --light
```

## 2. Bulk-Data Long-List & Streaming Scroll Stress

Verify scroll position stability (no forced jump-to-bottom while reading history), smooth rendering, and zero stuck spinners with 220+ rich messages (code blocks, tables, inline images) and 56 concurrently updating tasks:

```sh
cd apps/nsh && nsh test test/conversation/BulkStreamingScrollStress.test.tsx
```

## 3. Five Real-Stack Golden Journeys (Zero Mocks)

Every journey must run against real Server, Runner, and CLI (`mocked: false`):

1. **Cold launch & safe auto-update** (`cold-launch-safe-auto-update`): Windows NTFS atomic replace + macOS Dock inode preserved.
2. **Account / API-key provider add + test + real chat turn** (`provider-add-test-real-chat`): Real upstream test and live streaming turn persisted through real server + runner.
3. **Task dispatch -> mid-run steer -> completion -> archive / read-only restore** (`task-dispatch-steer-archive-restore`): Live mid-run steer, read-only archive inspection, and workspace restore.
4. **Browser / desktop live screen real WebSocket streaming** (`live-screen-ws-streaming`): Continuous real WebSocket frames and clean reconnect without `WKWebView` disconnect loops.
5. **3-machine isolated Tailscale enrollment & remote task dispatch** (`three-machine-tailscale-remote-dispatch`): MacBook, Mac mini, and Linux enrolled over Tailscale with remote task dispatch across peers.

Generate a release-candidate evidence template and evaluate the Beta Go/No-Go gate:

```sh
node scripts/testing/beta-golden-journeys.mjs list
node scripts/testing/beta-golden-journeys.mjs init-template --out .claude/verify-evidence/beta-rc.json
node scripts/testing/beta-golden-journeys.mjs verify --input .claude/verify-evidence/beta-rc.json --out .claude/verify-evidence/beta-gate-report.json
```

The `verify` command exits `0` (`GO`) only when all 5 journeys report `status: "pass"`, `mocked: false`, and non-empty evidence artifact paths; otherwise it fails closed with exit code `1` (`NO_GO`).
