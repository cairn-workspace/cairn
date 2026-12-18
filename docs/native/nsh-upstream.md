# NSH upstream notes (v0.10.0, 138a434)

Found while building `apps/native`. Each has a minimal repro; none is worked around silently.

1. **No programmatic window drag.** `windowDrag` is a view prop only, and a `WebView` cannot be a drag region. A web page's own header cannot move the window. Repro: title strip with `desktop={{ windowDrag: true }}` drags; the same prop on a web view does nothing.
2. **`perfStats()` has no frame max or GC max.** Only fps, dropped and memory reach JS; the maximum frame time and GC pauses exist only in the `nsh::fps` log line. Timer callbacks that block the main thread do not show in `js` or `frame` either. `apps/native` reports a timer-lag stall instead.
3. **Edit shortcuts (#6446).** Roles without an explicit `shortcut` miss ⌘Z/⌘X/⌘C/⌘V/⌘A while a web view is focused. Workaround in `menu.ts` is the explicit shortcut per item.
4. **`nsh package` builds a release runner for 3 minutes when cargo is on `PATH`** (22 MB prebuilt versus 9 MB own runner, same app). The gate builds without cargo on purpose.
5. **`nsh check` cannot resolve workspace packages** (`@cairn/shared`) and generates `.nsh/` types beside `src/`, so a `src/tsconfig.json` is needed when the app lives in a subfolder.
6. **Packaged apps log `nsh::fps` only with `RUST_LOG`**, not `NSH_VERBOSE`. The docs say `-v` shows them.
