# Phone (`apps/nsh` on iOS)

- One store serves both layouts. `apps/nsh/App.tsx` draws `PhoneShell` where `isPhone` (`apps/nsh/src/lib/phone.ts`) and the desktop columns elsewhere; a page, sheet or list is the same component in both.
- `apps/nsh/src/lib/phone-nav.ts` owns the pages. `followStore` turns what the store opens (conversation, right tab, settings) into a page, and `followRoutes` tells the store what a swipe back left. Open things through the store (`selectView`, `setRightTab`, `openSettings`), never by pushing a route from a component.
- Adapt a shared piece once, where it is drawn, not in each page: bars in `apps/nsh/src/ui/top-bar.tsx`, popovers in `apps/nsh/src/ui/primitives.tsx`, dialogs in `apps/nsh/src/ui/app-sheet.tsx`, native menus in `popupMenu` (`apps/nsh/src/lib/popup-menu.ts`), field widths in `fieldWidth`.
- Anything at the top or the foot of the screen takes `barTop`, `barHeight`, `footRoom` or `dockFoot`: they hold the notch, the home bar and the keyboard.
- A phone runs no programs: guard every `spawn` with `isPhone` and give the phone its own way (a file goes to `Share`), or leave the action out (`desktopOnly` in `apps/nsh/src/lib/search-items.ts`).
- A row or button a finger presses is at least 34 pt high, a menu row 44; key hints and hover tips are not drawn.
- `apps/nsh/test/mobile/Phone.test.tsx` drives it headless; a new page also gets an `on: "phone"` entry in `apps/nsh/feature-map/map.ts`. For pictures run a test with `nsh test <file> --target ios`.
- A field for an address, key, code, path or search spreads `LITERAL_TEXT` (`apps/nsh/src/ui/literal-text.ts`), or the phone keyboard capitalizes and corrects it.
- Native iOS controls: build bars, docks, sheets, and menus with `SURFACE_PRESETS` (`glassEffect`), `glassOverPage()`, `GlassFill`, `nsh/base` (`Button`, `Sheet`, `NavStack`), and native `popupMenu`; keep touch targets `>= 44x44pt` and safe-area/dark-mode contrast aligned with Apple iOS HIG.
- Cairn mental model and icons: frame phone screens around Coordinator + Tasks/Workers, reuse canonical icons from `apps/nsh/src/ui/icons.tsx` (including `machineIconName` and `MachineMark`), and keep desktop-only chrome (`DiskCard`, promotional cards) off phone.
- Phone composer isolation: keep phone-specific composer layout in `apps/nsh/src/features/conversation/PhoneComposer.mobile.tsx` so desktop's locked composer files stay untouched.
