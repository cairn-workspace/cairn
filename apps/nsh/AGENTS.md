# Cairn Native macOS (`apps/nsh`) Rules

## Floating Surfaces, Press Feedback & Menus
- Shadow, glass, popup windows and press fills come only from `src/ui/surface-tokens.ts` and `src/ui/floating-primitives.tsx`; `scripts/gates/nsh-surface-gate.test.mjs` fails on a one-off.
- Compose every floating surface (`NativePopover`, `NativeTooltip`, search) from `FloatingWindow` + `FloatingSurface`. Glass draws its own rim: add no border to it on macOS.
- Popups appear and disappear in one frame. `src/lib/window-animation.ts` turns off AppKit's own window zoom for the app; add no fade, slide or scale on top. Expressive conversational UI (attachment stack spread/hover, media viewer) uses smooth cubic-bezier/spring motion, and the question card and other in-page panels open and close through `Reveal` (`src/ui/reveal.tsx`, 200 ms), while functional chrome stays instant.
- The composer is glass with the transcript scrolling beneath it: keep its dock free of any opaque background.
- Menu-like rows use `OptionRow` / `OptionContent` / `OptionHeading`, and segmented choices use `SegmentButton`. Selection is one translucent fill (`FILL`, its selected value); never `bg-background`, which reads as a hole in dark mode.
- Type size, icon size, row pitch and selection follow Raycast Agents; layout stays Cairn's own (the model picker keeps its two columns).
- Buttons are `MacButton` and choices from a list are `PopUpButton` (`src/ui/primitives.tsx`): flat grey fill, no border, no shadow. A setting keeps its place while it changes; its choices open in a native menu.
- Popovers, menus and sheets keep the `bg-popover/80` fill over their glass, so what moves behind them stays unreadable.
- Buttons that open popovers or act immediately use `NativePressButton` (`onPressDown`).
- Every visible copy button is `CopyButton` (`src/ui/copy-button.tsx`): it turns into a checkmark for a moment and shows no toast. Only menu items confirm a copy with a toast.
- A Coordinator conversation's steps come from its session records, placed between messages by `placeCoordinatorWork` (`src/lib/work-trace.ts`). Stored toolcall messages show only for the time before the loaded records.
- Tasks the Coordinator started show in its conversation as one `TaskGroup` (`src/components/TaskGroup.tsx`) at the point where they were started, placed by `placeStartedTasks` (`src/lib/started-tasks.ts`); each task is a separate row that updates in place. A running row's detail is its latest step (`followTaskSteps`), else `taskStanding` (`src/lib/task-standing.ts`), the one wording for its state: show only what the server reported. Every task's right-click menu is `openTaskMenu` (`src/ui/task-menu.ts`).
- Work traces render only through `WorkTraceDisclosure` (`src/components/WorkTrace.tsx`), and assistant replies, Coordinator's and workers', only through `AssistantReply`.
- Glass on macOS casts the system's own faint shadow, which is all Raycast Agents shows: add no `boxShadow` to a glass preset. The composer's wide glow is the one exception. Toolbar controls are `capsule` shells, the same on the left and the right of the window. The right tabs sit in the `track` preset.
- A page under the 52 pt window bar is `TopBar` followed by `TopBarScroll` (`src/ui/top-bar.tsx`): the content scrolls beneath the bar and fades out there. Back links are `BackButton` and icon rows in a popover are `MenuActionRow`, from the same file.
- Form controls come from `src/ui/fields.tsx`: text fields take `SHEET_INPUT`, a field with an icon or a neighbour is `FieldFrame`, a number is `NumberField` with its unit outside in `FieldNote`, an on/off choice in a row is `ToggleChip`, and a fact beside a sheet's buttons is `FooterFact`. In a form of fields a dropdown is `PopUpButton look="field"`.
- Accounts live in Settings → 模型与账号 (`src/components/ModelsSection.tsx`), beside the models they pay for. The machine popover lists machines only and shares `src/components/AccountParts.tsx`.
- A page that has not heard from the server shows `SkeletonRows`, never an empty or disconnected state.
- The sidebar and the right panel open and close only through `src/ui/panel-slide.ts` (200 ms, Raycast Agents' two curves). The conversation takes its final layout at once, the panel slides over it, and whatever sits on the panel's edge (title, toolbar buttons, tabs) moves as its `rider`. Never call `animateLayout()` in a change that opens or closes a panel.
- Buttons inside a toolbar capsule are `TOOLBAR_BUTTON` (28 pt in a 36 pt capsule): 4 pt on every side, no gap.
- A form's `PopUpButton` is as wide as its value and sits at the right edge; the row's hint explains the value picked.
- Every search box is `SearchField` and every empty list is `EmptyState` (`src/ui/search-field.tsx`); every wait is a piece from `src/ui/loading.tsx`.
- Search is nsh `Command` inside `FloatingWindow`; its items come from `src/lib/search-items.ts`.

- Motion durations and curves are Raycast Agents' own, read from its styles: a fold arrow is `FoldChevron` (180 ms, 150 ms in a work trace) and never two pictures, a step that arrives in a running trace is `Appear` (300 ms), and a pulsing dot breathes in 1600 ms down to 0.35.
- Hover fills arrive at once and fade out over 150 ms (`HOVER_FADE`). Rows and plain buttons light up with the idle `FILL`; a control that already has a fill goes to `hover:bg-foreground/[0.12]`. The gate lists every allowed hover.

## Native Controls, Forms & References
- On macOS a control is the system's own whenever AppKit has one that looks at least as good; how it looks decides, and packaging or CI cost never does. Switch, spinner, scroller, date field and sheet live in the app's crate (`native/src/macos.rs`), are declared in `src/ui/native-controls.tsx`, and are used through `ToggleSwitch`, `Spinner`, `AppScroll`, `MomentField` and `AppSheet`, which also hold the drawn version. A sheet appears only when every `Mark` in it is drawn (`MarksShown` in `src/ui/app-sheet.tsx`) for other platforms.
- The crate pins every NSH crate to the version of the `nsh` CLI in `scripts/testing/install-nsh.mjs`; raise both together.
- Tests drive a native control with `app.nativeEvent(testID, "change", { … })`.
- Forms are `FormSheet` with `SheetRow`, `SheetHeading`, the `SHEET_INPUT` skin and `SheetButton`, following Raycast Agents' New Automation, Create Project and New MCP Connector sheets. ⌘↩ confirms. Clear its state right at close.
- A Coordinator question (`ask_user_question` message, `src/lib/pending-question.ts`) is answered in `QuestionPanel` above the composer; while one waits, the composer is its answer field.
- Before building or changing a feature, form or card, use the same thing in a reference product by hand and put its picture beside ours in the report. Compare with both apps active and the crop enlarged to the control: macOS greys glass and shadows in inactive windows.

## Composer, Attachments & Right Panel
- The message box is `ComposerEditor` (`src/ui/composer-editor.tsx`, nsh `RichEditor`): only lists form while typing, everything else stays plain text, and `composerDocText` turns the document back into the Markdown that is sent. Enter sends, Shift+Enter continues.
- Voice input is `createVoiceInput` (`src/lib/voice-input.ts`) over the framework's `nsh-extra` `Speech`, drawn by `VoiceControls`; an engine of our own (#6328) replaces what is behind it, not its interface. The button shows only where `Speech.available()` says so. While it listens the editor is locked and Return ends dictation instead of sending.
- The model button always shows model and effort; when space runs out the box grows a row instead.
- Pictures, videos, quotes and files render only through `src/components/MessageAttachments.tsx`, in messages and waiting in the composer; opening one goes through `openAttachment`. Ask the server for a resized picture only for JPEG: resizing drops transparency to black.
- Single user-sent attachments in `UserBubble` right-align via `align="end"` on `AttachmentImage` and `ReplyFile`; assistant attachments stay `align="start"`.
- Embedded dimension-switching panels (charts, usage, model/provider details) keep a fixed height with internal scrolling; never let tab/filter switches jump outer layout height.
- Runner CLI install sheets (`MachinesSection.tsx`) resolve non-loopback URLs via `src/lib/remote-url.ts` and never render loopback-only commands; when only loopback exists, show the warning and link to `settings("remote")`.
- The Outputs tab lists what `collectOutputs` (`src/lib/outputs.ts`) finds: design pages plus every file in a reply. Its cards are `OutputCard`.
- ⌘T opens the `new-tab` page; "+" opens the menu. Both list `RIGHT_TAB_DEFS`. What a machine offers, and why it does not, comes from `src/lib/machine-surfaces.ts`.

## Icons
- Source of truth: `apps/nsh/scripts/sync-icons.mjs` generates `src/ui/glyph-registry.ts` (Raycast's own set, npm `@raycast/icons`; `lucide-react` redrawn at the same stroke weight only where Raycast has no such icon) and `src/ui/brand-registry.ts` (brand vectors from `simple-icons` plus official 4-color Slack).
- Draw UI icons through `Icon`: 16 by default, 18 in toolbars, 12 for a mark inside something small. The stroke weight belongs to the set, so `IconSize` lists the sizes and there is no weight to pass.
- Coloured settings tiles are `SettingsIconBadge`; `src/ui/badge-glyphs.ts` draws each tile whole. A tile picks one of its seven skins (never a new colour), pictures a concrete object, and tints the picture with the skin's ink.
- Images of our own data are `Mark`, so sheets can wait for them.
- Never hand-code inline brand SVG paths in components.
- App/connector tiles use `AppBrandTile` with strict 3-tier fallback: `BRAND_REGISTRY` vector → remote/Composio `logoUrl` `<Image>` with `failedLogoUrls` cache → neutral 2-letter monogram.

## Shared Domain Reuse
- Usage analytics (`src/lib/usage-model.ts`) mirrors `packages/shared/src/records/daily-usage.ts` and `apps/web/src/usage/usage-model.ts` (`days=371`, 53-week quantile binning, neutral graphite `heat-0..heat-4` tokens).
- Usage outside Cairn comes from the server's daily usage (`outside`, `machines`), which every runner reports; the client never reads local agent logs.
- Connector catalog (`src/lib/mcp-directory.ts`) federates native + `packages/shared` remote MCP + Composio 2,175+ toolkits (`${host.url}/data/composio/toolkits.json` with bundled fallback), deduplicated and paginated (`PAGE_SIZE = 40`).

## App Updates

- The app updates itself through `nsh/updater` alone: `src/lib/app-update.ts` is the state machine and `src/store/app-store.ts` wires it to `checkForUpdate` / `downloadUpdate` / `installAndRestart` / `installOnQuit`.
- UI reads the `appUpdate*` signals and calls the update functions beside them; it imports no `nsh/updater` module and keeps no version, download or skip state of its own.
- Checks and downloads run in the background; an update installs only when the user asks, or on quit after `armUpdateOnQuit()`. Nothing restarts on its own.
- `nsh.json` `updater` names the manifest and the public key the app trusts; the release workflow stamps version and manifest URL at package time, so the repository's `version` is not the released one.
- Every platform the manifest lists updates the same way, so no platform branch in the app decides how updates work.
- An install that cannot replace the app leaves it as it was, and there is no trial-boot rollback: a bad build is fixed by shipping the next one.

## Gates
- Zero new JS/TS source comments (`scripts/gates/comment-source-gate.mjs`).
- Run `nsh check` and `nsh test` on each `*.test.tsx` after edits.
- CI runs `nsh check` and every `*.test.tsx` headless on Linux (job `native-client`, which also builds the Rust crate) with the nsh version and checksum pinned in `scripts/testing/install-nsh.mjs`; raise the pin in the change that adopts a new nsh.
- Composer mentions are `[label](kind:id)` in text (`src/lib/mentions.ts`), as on the web; show owner text through `mentionsAsText`.
- Find in conversation: draw a new kind of message text with `FindableText` and list it in `findBlocks` (`ConversationPane.tsx`) under the same key.
- UI visual acceptance and HTML report workflow: `ui-acceptance-report` skill (`~/.gemini/skills/ui-acceptance-report/SKILL.md`) — put reference screenshots (Raycast Agents) on the LEFT, keep only 2 comparison images per item with labels outside image frames, embed real MP4 `<video>` instead of GIFs, and include right-side textarea-only annotations with Copy/Export All placed at the bottom.
