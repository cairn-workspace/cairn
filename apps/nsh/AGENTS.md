# Cairn Native macOS (`apps/nsh`) Rules

## Floating Surfaces, Press Feedback & Menus
- Shadow, glass, popup windows and press fills come only from `src/ui/surface-tokens.ts` and `src/ui/floating-primitives.tsx` (`scripts/gates/nsh-surface-gate.test.mjs`).
- Popovers and tooltips are `FloatingWindow` + `FloatingSurface`; search and the `/` and `@` lists stay inside the window as `FloatingSurface preset="palette"`. All share the composer's `GLASS`, which draws its own rim: no border or fill on macOS.
- No glass on glass: `FloatingSurface` tells what it holds through `OnGlass`, `SearchField` turns plain there, and `scripts/gates/nsh-surface-gate.test.mjs` fails on any other glass shell inside one. A `FloatingWindow` starts on its own ground.
- Popups appear and disappear in one frame. `src/lib/window-animation.ts` turns off AppKit's own window zoom; add no fade, slide or scale. The attachment stack and media viewer move with springs, and the question card and other in-page panels open and close through `Reveal` (`src/ui/reveal.tsx`, 200 ms).
- The composer is glass with the transcript scrolling beneath it: keep its dock free of any opaque background.
- Menu-like rows use `OptionRow` / `OptionContent` / `OptionHeading`, and segmented choices use `SegmentButton`. Selection is one translucent fill (`FILL`, its selected value); never `bg-background`, which reads as a hole in dark mode.
- Type size, icon size, row pitch and selection follow Raycast Agents; layout stays Cairn's own (the model picker keeps its two columns).
- Buttons are `MacButton` and choices from a list are `PopUpButton` (`src/ui/primitives.tsx`): flat grey fill, no border, no shadow. A setting keeps its place while it changes; its choices open in a native menu.
- Buttons that open popovers or act immediately use `NativePressButton` (`onPressDown`).
- Every visible copy button is `CopyButton` (`src/ui/copy-button.tsx`): it turns into a checkmark, without a toast. Only menu items confirm a copy with one.
- A Coordinator conversation's steps come from its session records, placed between messages by `placeCoordinatorWork` (`src/lib/work-trace.ts`). Stored toolcall messages show only for the time before the loaded records.
- Tasks the Coordinator started show in its conversation as one `TaskGroup` (`src/components/TaskGroup.tsx`) at the point where they were started, placed by `placeStartedTasks` (`src/lib/started-tasks.ts`); each task is a separate row that updates in place. A running row's detail is its latest step (`followTaskSteps`), else `taskStanding` (`src/lib/task-standing.ts`): show only what the server reported. Every task's right-click menu is `openTaskMenu` (`src/ui/task-menu.ts`).
- Work traces render only through `WorkTraceDisclosure` (`src/components/WorkTrace.tsx`), and assistant replies, Coordinator's and workers', only through `AssistantReply`.
- Glass on macOS casts the system's own faint shadow, which is all Raycast Agents shows: only the `composer` and `palette` presets add a `boxShadow`. Toolbar controls are `capsule` shells, the same on the left and the right of the window. The right tabs sit in the `track` preset.
- A page under the 52 pt window bar is `TopBar` followed by `TopBarScroll` (`src/ui/top-bar.tsx`): the content scrolls beneath the bar and fades out there. Back links are `BackButton` and icon rows in a popover are `MenuActionRow`, from the same file.
- Form controls come from `src/ui/fields.tsx`: text fields take `SHEET_INPUT`, a field with an icon or a neighbour is `FieldFrame`, a number is `NumberField` with its unit outside in `FieldNote`, an on/off choice in a row is `ToggleChip`, and a fact beside a sheet's buttons is `FooterFact`. In a form of fields a dropdown is `PopUpButton look="field"`.
- Accounts live in Settings → 模型与账号 (`src/components/ModelsSection.tsx`), beside the models they pay for. The machine popover lists machines only and shares `src/components/AccountParts.tsx`.
- A page that has not heard from the server shows `SkeletonRows`, never an empty or disconnected state.
- The sidebar and the right panel open and close only through `src/ui/panel-slide.ts` (200 ms, Raycast Agents' two curves). The conversation takes its final layout at once, the panel slides over it, and whatever sits on the panel's edge (title, toolbar buttons, tabs) moves as its `rider`. Never call `animateLayout()` when a panel opens or closes.
- Buttons inside a toolbar capsule are `TOOLBAR_BUTTON` (28 pt in a 36 pt capsule): 4 pt on every side, no gap.
- A form's `PopUpButton` is as wide as its value and sits at the right edge; the row's hint explains the value picked.
- Every search box is `SearchField` and every empty list is `EmptyState` (`src/ui/search-field.tsx`); every wait is a piece from `src/ui/loading.tsx`.
- Search is nsh `Command`; its items and actions come from `src/lib/search-items.ts`, and an action with a shortcut is bound in `App.tsx` with `overFocused`, or the message box keeps the key.
- Where a message goes: the result of a click is a toast, of a connection or key check `ConnectionTest`; a page that fails to load says so in place with retry; a failed turn is a divider in the conversation, a lost connection a floating pill, an approval a `NoticeCard`, a question its answers; disk and updates are cards at the sidebar's foot; a wrong field is said beside it.
- Motion takes Raycast Agents' durations and curves: `FoldChevron` for every fold arrow, `animateLayout("fold")` for what it folds, `Appear` for a step arriving in a running trace.
- Hover fills arrive at once and fade out over 150 ms (`HOVER_FADE`); the gate lists every allowed hover.

## Native Controls, Forms & References
- On macOS a control is the system's own whenever AppKit has one that looks at least as good; looks decide, packaging or CI cost never does. Switch, spinner, scroller, date field and sheet live in the app's crate (`native/src/macos.rs`), are declared in `src/ui/native-controls.tsx`, and are used through `ToggleSwitch`, `Spinner`, `AppScroll`, `MomentField` and `AppSheet`, which also hold the drawn version. A sheet appears only when every `Mark` in it is drawn (`MarksShown` in `src/ui/app-sheet.tsx`) for other platforms.
- The crate pins every NSH crate to the version of the `nsh` CLI in `scripts/testing/install-nsh.mjs`; raise both together.
- Tests drive a native control with `app.nativeEvent(testID, "change", { … })`.
- Forms are `FormSheet` with `SheetRow`, `SheetHeading`, the `SHEET_INPUT` skin and `SheetButton`, following Raycast Agents' New Automation, Create Project and New MCP Connector sheets. ⌘↩ confirms. Clear its state right at close.
- A Coordinator question (`ask_user_question` message, `src/lib/pending-question.ts`) is answered in `QuestionPanel` above the composer; while one waits, the composer is its answer field.
- Before building or changing a feature, form or card, use the same thing in a reference product by hand and put its picture beside ours in the report. Compare with both apps active, enlarged to the control: macOS greys glass in inactive windows.

## Composer, Attachments & Right Panel
- The message box is `ComposerEditor` (`src/ui/composer-editor.tsx`, nsh `RichEditor`): only lists form while typing, everything else stays plain text, and `composerDocText` turns the document back into the Markdown that is sent. Enter sends, Shift+Enter continues.
- Voice input is `createVoiceInput` (`src/lib/voice-input.ts`), the only user of `nsh-extra` `Speech`; an engine of our own (#6328) goes behind it. The button shows only where `Speech.available()`.
- The composer always has two rows: text above, controls below, the same height on the start page and in a conversation. The model button always shows model and effort.
- Pictures, videos, quotes and files render only through `src/components/MessageAttachments.tsx`, in messages and waiting in the composer; opening one goes through `openAttachment`. Ask the server for a resized picture only for JPEG: resizing drops transparency to black.
- Single user-sent attachments in `UserBubble` right-align via `align="end"` on `AttachmentImage` and `ReplyFile`; assistant attachments stay `align="start"`.
- A file is one tile, `FileTile`: grey paper with its letters pressed in, name, type. The composer and messages share it; colour never marks a file type. Waiting files add the round × over the corner, shown on hover and focus and always on a failed one, whose tile uploads again when pressed.
- Replies offered to the owner, as answers to a question or after a turn, are `ReplyChips` (`src/ui/reply-chips.tsx`): one click sends, the first also with ⌘↵ while the box is empty, and a waiting question hides the others. Their data comes from `liveQuickReplies` in `packages/shared`.
- What a turn used is in the tooltip of its time, never in the transcript.
- A picture named in a reply loads only from an absolute path on this Mac or from the server's attachments, never from a web address.
- Embedded dimension-switching panels (charts, usage, model/provider details) keep a fixed height with internal scrolling; never let tab/filter switches jump outer layout height.
- Runner CLI install sheets (`MachinesSection.tsx`) resolve non-loopback URLs via `src/lib/remote-url.ts` and never render loopback-only commands; when only loopback exists, show the warning and link to `settings("remote")`.
- The Outputs tab lists what `collectOutputs` (`src/lib/outputs.ts`) finds: design pages plus every file in a reply. Its cards are `OutputCard`.
- ⌘T opens the `new-tab` page; "+" opens the menu. Both list `RIGHT_TAB_DEFS`. What a machine offers, and why it does not, comes from `src/lib/machine-surfaces.ts`.

## Icons
- Source of truth: `apps/nsh/scripts/sync-icons.mjs` generates `src/ui/glyph-registry.ts` (Raycast's own set, npm `@raycast/icons`; `lucide-react` redrawn at the same stroke weight only where Raycast has no such icon) and `src/ui/brand-registry.ts` (brand vectors from `simple-icons` plus official 4-color Slack).
- Draw UI icons through `Icon`: 16 by default, 18 in toolbars, 12 for a mark inside something small. The stroke weight belongs to the set, so `IconSize` lists the sizes and there is no weight to pass.
- Coloured settings tiles are `SettingsIconBadge`; `src/ui/badge-glyphs.ts` draws each tile whole. A tile picks one of its seven skins (never a new colour), pictures a concrete object, and tints the picture with the skin's ink.
- Images of our own data are `Mark`, so sheets can wait for them.
- App/connector tiles use `AppBrandTile` with strict 3-tier fallback: `BRAND_REGISTRY` vector → remote/Composio `logoUrl` `<Image>` with `failedLogoUrls` cache → neutral 2-letter monogram.

## Shared Domain Reuse
- Usage analytics (`src/lib/usage-model.ts`) mirrors `packages/shared/src/records/daily-usage.ts` and `apps/web/src/usage/usage-model.ts` (`days=371`, 53-week quantile binning, neutral graphite `heat-0..heat-4` tokens).
- Usage outside Cairn comes from the server's daily usage (`outside`, `machines`); never read local agent logs.
- Connector catalog (`src/lib/mcp-directory.ts`) federates native + `packages/shared` remote MCP + Composio 2,175+ toolkits (`${host.url}/data/composio/toolkits.json` with bundled fallback), deduplicated and paginated (`PAGE_SIZE = 40`).

## This Computer
- `src/api/this-computer.ts` alone starts and stops what runs here: its own server, or its Runner for a remote server (`runsTasksHere` in the saved host). Quit and sign-out stop it.

## App Updates
- The app updates itself through `nsh/updater` alone: `src/lib/app-update.ts` is the state machine and `src/store/app-store.ts` wires it to `checkForUpdate` / `downloadUpdate` / `installAndRestart` / `installOnQuit`.
- UI reads the `appUpdate*` signals and calls the update functions beside them; it imports no `nsh/updater` module.
- Checks and downloads run in the background and a downloaded update installs at quit; only the user restarts it early.
- `nsh.json` `updater` names the manifest and the public key the app trusts; the release workflow stamps version and manifest URL at package time.

## Gates
- Zero new JS/TS source comments (`scripts/gates/comment-source-gate.mjs`).
- Run `nsh check` and `nsh test` on each `*.test.tsx` after edits.
- CI runs `nsh check` and every `*.test.tsx` headless on Linux (job `native-client`, which also builds the Rust crate) with the nsh version and checksum pinned in `scripts/testing/install-nsh.mjs`; raise the pin in the change that adopts a new nsh.
- Composer mentions are `[label](kind:id)` in text (`src/lib/mentions.ts`), as on the web; show owner text through `mentionsAsText`.
- Find in conversation: draw a new kind of message text with `FindableText` and list it in `findBlocks` (`ConversationPane.tsx`) under the same key.
- UI visual acceptance and HTML report workflow: `ui-acceptance-report` skill (`~/.gemini/skills/ui-acceptance-report/SKILL.md`) — reference (Raycast Agents) on the LEFT, 2 images per item, both windows and their side panels the same size, and an MP4 for anything that moves.
