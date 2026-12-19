# UI smoothness budgets

`pnpm --filter @cairn/web perf` replays real Coordinator turns into the built web app (production build, headless Chromium, API mocked at the network edge) and fails when a number below is over its ceiling. CI runs it in the `journeys` browser job. The same replays judge the NSH rewrite: the fixtures and probes only need a page that renders a transcript, a composer and a typing row.

Ceilings in `budgets.json` are today's measured level plus the margin needed to survive host noise (the dev box swings 2-3x on wall-time numbers; CPU and counts are steadier). Each timing test keeps the best of up to 3 attempts and retries only on a breach, so noise has to lose three times while a real regression loses every time. Tighten a ceiling in the same change that lands the fix. Raising one needs a written reason in the commit.

| Budget | Key in `budgets.json` | Ceiling | Today (main, Chromium, 3-6 runs) | NSH end state | Why this number |
|---|---|---|---|---|---|
| Cold start to first message painted | `coldStartMs.median` / `.max` | 2000 / 3000 ms | 440-730 / 470-1320 ms | 400 ms | NSH pilot starts in 0.4 s; the owner reads the first message, not a spinner. API answers instantly in the mock, so this is UI cost only. |
| Keystroke to glyph, idle | `keystroke.idle.p95Ms` | 32 ms | 17-23 ms | 8 ms | Keydown to the next frame after it. One 60 Hz frame (16.7 ms) is the floor of this measure; a single blocked frame still passes, two do not. |
| Keystroke to glyph, reply streaming | `keystroke.streaming.p95Ms` | 36 ms | 20-22 ms | 8 ms | Typing while a reply streams is the case the owner feels. A 35 ms handler injected in the composer turns this red. |
| Long frames while a reply streams | `stream.loafOver50`, `.loafMaxMs`, `.framesOver50` | 8, 250 ms, 12 | 0-1, 0-57 ms, 0 | 0, 50 ms, 0 | Long Animation Frames over 50 ms and rAF gaps over 50 ms across the think-reply and tools-heavy replays. |
| Long frames while scrolling 1200 messages | `scroll.loafOver50`, `.loafMaxMs`, `.framesOver50` | 10, 400 ms, 8 | 1-7, 55-180 ms, 0-3 | 0, 50 ms, 0 | 90 wheel steps up through paged history, 40 back down. |
| Idle CPU, nothing changing | `idleCpu.settled.treePercent` / `.mainThreadPercent` | 8 % / 4 % | 3.1-3.7 % / 1.3-2.0 % | about 0 % | Whole browser process tree (one core = 100 %) and renderer main thread over 6 s. |
| Idle CPU, waiting for a reply | `idleCpu.waiting.drawnQuadsPerFrame` / `idleCpu.waiting.mainThreadPercent` | 14 / 5 % | 12.45 locally (identical on repeated runs); was 37.11 (CI 36.94) with the sidebar row icon, header glyph and typing row all animating, and 22.44 before the bottom-anchored send (f37096761) | about 0 | Software-compositor quads drawn per frame (`SoftwareRenderer::DoDrawQuad` per `Display::DrawAndSwap`, traced for 3 s) while the thinking row waits. Every animating site adds the quads its damage rect touches, so a wider damage union (bottom-anchored `typing-dots` far below the sidebar and header glyphs: 22.44 to 37.11) or an extra animation (a 40 px one: 43.39) moves it, and the sidebar row icon and header glyph holding still dropped it to 12.45, leaving the typing row as the one working animation. It is a count, so runner speed and contention do not move it. It replaces `idleCpu.waiting.treePercent` (CPU % of the whole tree: 25.3 locally and 22.8-29.3 on CI for the same code, which sat on the old ceiling of 22; it still prints for reference with no ceiling). The ceiling is the measured value plus about 12 %. In WebKit the same page fell from 51.7 % to 4.8 % (Mac mini, `top`). |
| JS heap after GC, 1200 messages | `memory.heapMb` | 40 MB | 19.4 MB | well under 60 MB total | Retained JS after a forced collection, after scrolling the whole history. |
| Browser process tree PSS | `memory.pssMb` | 450 MB | 180-312 MB | 60 MB | Proportional memory of every browser process; headless Chromium on Linux, so compare trends, not the absolute value. |
| Initial JavaScript, gzipped | `initialJsGzipKb` | 480 KB | 450.6 KB | smaller | Entry plus every preloaded chunk in `index.html`. Replaces Gate 7's entry check, which measured a 2.2 KB bootstrap chunk. |
| Cold open of a long thread | `coldOpen.gapPx`, `coldOpen.fromBottomPx` | 45 px, 4 px | 32 px, 0 px | same | Gap between the last message and the composer after the open settles (normal 32-41 px) and distance of the scroll position from the bottom. A 400-message thread used to keep a 4126 px min-height and show a 97 px gap. |

## Desktop window (daily, Mac mini, not on the merge path)

The tables above are Chromium; the desktop app is WKWebView, where the same CSS costs differently. Playwright WebKit on Linux does not reproduce the gap (software compositing: 58-81 % of a core with the stepped strip, 60 % without), so the check that can tell is the real Tauri window.

`scripts/ops/release/desktop-idle-cost.mjs` runs daily from tw-dev (`cairn-desktop-idle.timer`): it serves the built web app with the replay shim (`desktop/inject.ts`, the same fixtures and mocked API as the gate, 400 history rows) over an ssh tunnel to the mini, opens a test build of the Tauri shell with its own bundle id (`~/cairn-perf/Cairn.app`, built by `desktop/mini-setup.sh`) and samples the shell plus its WebContent, GPU and Networking processes (`desktop/measure.py`) for a settled thread, a reply being waited for and a reply streaming, then holds streaming for an hour for memory growth. The window must be on screen. Ceilings are in `desktop/budgets.json`; each timed state is measured up to 3 times and passes if any run is inside. A pass writes `~/.local/state/cairn/desktop-idle/last.json` and nothing else; a breach, or a run that could not measure, also files one `[auto:failure]` issue (same fingerprint updates the open one) and exits 1.

| State | Ceiling (median, % of one core) | Before (main, 180 s) | After |
|---|---|---|---|
| Settled thread | 3 | 1.2 | 0.8 |
| Waiting for a reply | 10 | 26.1 (19-27) | 3-5 (best of 3 runs) |
| Streaming | 15 | 25.7 (17-32) | 9.2 |

Cause of the before numbers: the logo loader's stroke strip ran `steps(48)` on `transform`. WebKit does not composite a stepped transform animation, so the page restyled on every frame for as long as the thinking row or any busy spiral showed (WebContent 18-20 %, shell 4-5 %). The strip is now one `linear` animation with a held keyframe span per column (`frameStripKeyframes`), same frames, composited. `test/frame-strip-motion.test.ts` fails on a stepped strip.

## Flicker definition (machine-checked)

A replay is flicker-free when it produces none of these, counted by `probes.ts`:

| Signal | Meaning | Ceiling | Main today |
|---|---|---|---|
| `flicker.opacityDip` | A row, typing row or streaming text that was fully visible in one frame is below half opacity in a later frame while still mounted (a re-run enter fade). | 0 | 0 |
| `flicker.blink` | A visible row, typing row or streaming text disappears and returns within 500 ms with no scrolling. | 1 | 0 |
| `flicker.remountTotal` | A keyed element (list row, thread header, composer, task chip, typing row) unmounted and re-mounted within 1 s. Sum over all replays. A typing row that turns into a landed reply and reappears as a new row below it is not a remount; the old row must still exist without it. | 1 | 0 |
| `flicker.placeholderFlash` | A skeleton, loading marker or `aria-busy` element added after content was visible and gone within 600 ms. | 0 | 0 |
| `projectSwitch.greetingFlash` / `cls.project-switch` | Switching to a project whose 200-row history takes 500 ms to arrive: times the empty-project greeting (「你想在 … 里做什么？」) appeared, and layout shift. | 0 / 0.01 | 0 / 0 (was 1 / 0.19: the greeting stood in for the history, then 522 px of rows replaced it) | 0 | A thread was treated as fresh before its messages had loaded, so a project with history first read as empty. |
| `cls.<replay>` | Layout Instability score of that replay, excluding shifts right after input. | per replay in `budgets.json` | 0.002-0.08; `first-send-empty` ~0.21 (ceiling 0.28 stays: see below) |
| `scroll.cls` | Same, while scrolling 1200 messages. | 30 | 18-22 (still failing, see below) |

## Known failures on main (listed, not fixed)

- Scrolling up through a long history shifts the page by CLS about 18-22 (ceiling 30). Measured cause: every time the top is reached, an older page is prepended and `react-virtuoso` renders one frame with its list `margin-top` at the estimated height of the new rows (6090 px for 95 rows at 64 px) while `scrollTop` is still 0; the anchor correction in `oar/virtuoso-stream.tsx` lands a frame later. Mid-page shifts come from the same lag when rows above the viewport are measured. Removing `content-visibility`, a 1800 px top overscan and `skipAnimationFrameInResizeObserver` were each tried and left the score at 19-23 (the last also doubled the long frames). The fix lives in the scroll anchoring of `virtuoso-stream.tsx`.
- The typing row used to show up as two intermittent remounts (`steer-chips`, `tools-heavy` on CI) that were the probe counting the old typing row turning into an interim reply and a new typing row appearing below it. The probe now ignores that move (negative control with the old turn keys: 4 remounts, red). The run ends with the final reply: the server marks that message `runSettled` and the client clears the run in the same patch.
- `steer-chips` types ten `x` but the harness lands the fixture's 153-character user message, so the sent row grows from 36 px to 124 px when the echo lands. The score counts that growth only when it lands after the input window: 1 of 12 runs at 2x CPU throttle (+0.0042, 0.0209 instead of 0.0167), 0 of 12 unthrottled. Production echoes what was typed. Landing the typed text instead makes the conversation too short to overflow, and the steer row then hits the bottom-alignment cost described under `cls.first-send-empty`.

## Fixed (kept as guards)

- `cls.first-send-empty` ceiling 0.28 is the cost of bottom alignment, not a regression to fix: after sending, the message sits at the bottom (owner decision, #162), so while the first reply grows in an empty, non-overflowing conversation every row above it moves up (measured 0.2085: six steps of about 0.003, one of 0.027 and the final reply landing at once, 104 px to 506 px, 0.146). Zero would need top alignment until the first overflow, which reverses that decision. Do not lower the ceiling toward 0.02 or raise it past 0.28 without the owner.
- First send in an empty conversation: the composer was keyed by the stream key, so creating the first thread remounted it and its context meter showed the loading placeholder again (CLS 0.08-0.19). The key now carries over from the empty conversation to the thread it becomes. The quick-reply row (`MessageScrollerItem`) also reserved 10 rem through `content-visibility: auto` and collapsed to its real 60 px on first paint; the quick-reply row now opts out of `content-visibility` (other rows keep it). Restoring unconditional `justify-end` bottom-anchoring raises `cls.first-send-empty` to ~0.21 (ceiling 0.28) as `chief-virtual-rows` grows upward before the empty thread overflows; composer remount (`flicker.remountTotal`, ceiling `1`) and loading placeholder flash (`flicker.placeholderFlash`, ceiling `0`) remain gated.
- A steer sent while a turn runs no longer starts a new reply-slot turn, so the live typing row keeps its key and its element (`StreamTurnTracker` in `chief/chief-message-rows.tsx`).
- A task chip in a reply rendered without its status glyph until the task list arrived, then gained a 14 px glyph: the chip grew 18 px wider, the text after it moved right and its line grew from 22 px to 24 px, lifting the bottom-anchored list (0.0058 in `steer-chips`, 0.0060 in `long-reply`, every run at 2x CPU throttle, on the no-bootstrap path the harness serves; CI 0.0207 and 0.0118). While the first task list load is in flight a chip reserves the glyph box (`TaskGlyphSlot` in `components/task-glyph.tsx`). Guarded by C34 in `e2e/no-layout-shift.spec.ts`.
- Harness fidelity: a replayed send now lands the user row with its `clientMessageId` as the server publishes it, and a fixture whose timeline has no user message (`long-reply`) drops the history's last turn so the typed message is the send, instead of landing an assistant row as the sent message.

## Signals tried

| Signal | Verdict |
|---|---|
| MutationObserver remove/re-add of keyed elements (1 s window) | Kept. Main 8-10 per pass, the reverted send fix 19. Counts, not wall time, so steady. |
| Per-frame opacity of visible rows | Kept. Main 0 in every pass, the reverted send fix 9-10 per pass. |
| Layout Instability API | Kept as a ceiling, not a zero line: legitimate streaming growth scores a little. |
| Long Animation Frames and rAF gaps | Kept for the speed budgets only; they jump with host load, hence best-of-3. |
| Screencast frame diffs (A-B-A pattern, CDP `Page.startScreencast`) | Dropped. Zero detections on the reverted send fix at two thresholds: the dip lasts one frame and headless screencast drops frames. |

## Fixtures

`fixtures/*.json` are built by `node apps/web/perf/build-fixtures.mjs <dir with cairn-all.json>` from `agent-passage.mjs api --target prod GET /api/oar/coordinator/threads/<id>/records?limit=500&beforeSeq=...` pages (read-only). Every letter, digit and CJK character is replaced by a deterministic other one of the same class, so lengths, line breaks, markdown, code fences and task chips (`[title](todo:id)`, ids renumbered) survive while no real text, id or token does. Idle gaps over 1.5 s are capped. The 1200-message conversation tiles the rows of those six fixtures at load time (`longHistory` in `harness.ts`).

## Desktop baseline (Mac mini, M4, load about 4, 2026-12-18)

Xcode is not installed, so no Instruments or xctrace. Two tools that need no Xcode:

1. Installed Cairn.app (owner's running app, never touched): `top -l 13 -s 5` on its processes, first sample dropped, 12 samples. The single-instance plugin blocks a second copy of the app, so the same replays cannot run inside it; this is passive.
2. The same replays on Playwright's WebKit (`webkit-2359`, the engine family Tauri uses), headless, 5 runs, driven by `mini-baseline.ts` with a throwaway Node under `/tmp` (removed afterwards). WebKit has no Layout Instability or Long Animation Frames API, so only frame gaps, keystroke, CPU, memory and the DOM flicker probes apply.

| Measure | Installed app (2 x 12 samples) | WebKit replays (median, min-max of 5 runs) |
|---|---|---|
| WebContent CPU, steady state | 20.5-27.0 % of a core | settled idle 11.5 % (9.5-12.1); waiting for a reply 44.8 % (38.4-58.4); streaming 52.8 % (50.0-59.7) |
| GPU process CPU | 14.1-22.2 % | included above |
| Shell (cairn-tauri) CPU | 2.5-5.3 % | n/a |
| Networking CPU | 0.0-0.9 % | n/a |
| Memory | WebContent 716 MB, GPU 149 MB, shell 68 MB | all new WebKit processes 554 MB (534-676) |
| Cold start to first message | not measurable passively | 295 ms (231-332) wall, mocked API |
| Keystroke p95 while streaming | not measurable passively | 20 ms (18-21) |
| Frame gap p95, stream and scroll | n/a | 18 ms, 18 ms; frames over 50 ms while scrolling 1200 rows: 0-2 |
| Flicker probes (DOM) | n/a | 0 opacity dips, 0 blinks, 0 remounts |

The installed app was sampled twice with no Coordinator turn running (prod records: last turn ended 06:47:58 UTC, sample 06:49-06:51; second sample 07:21-07:22, last turn ended 07:19:58). Sample 1: WebContent 24.6-27.0 %, GPU 21.5-22.2 %. Sample 2: WebContent 20.5-23.8 % (695 MB), GPU 14.1-19.3 % (190 MB), shell 3.2-5.3 %. So an idle installed app costs 37-50 % of a core, flat. Worker tasks and other panes were not inspected, so the cause is not isolated; the waiting-for-a-reply animation measured above is one candidate.
