# Cairn Native macOS (`apps/nsh`) Rules

**Feature map**: to open, use or photograph any page, `node scripts/testing/nsh-feature-map.mjs list|show <id>|shots <id>`. A change to a page changes its entry in `feature-map/map.ts` (gate and walk in CI).

## Floating Surfaces, Press Feedback & Menus
- Shadow, glass, popup windows and press fills come only from `src/ui/surface-tokens.ts` and `src/ui/floating-primitives.tsx` (`scripts/gates/nsh-surface-gate.test.mjs`).
- Popovers and tooltips are `FloatingWindow` + `FloatingSurface`; search and the `/` and `@` lists stay inside the window as `FloatingSurface preset="palette"`. All share the composer's `GLASS`, which draws its own rim: no border or fill on macOS.
- No glass on glass: `SearchField` turns plain inside a `FloatingSurface` (`OnGlass`), and the same gate fails on any other glass shell inside one.
- Popups appear and disappear in one frame (`src/lib/window-animation.ts` turns off AppKit's zoom). The attachment stack and media viewer move with springs; in-page panels open and close through `Reveal` (`src/ui/reveal.tsx`, 200 ms).
- The composer is glass with the transcript scrolling beneath it: keep its dock free of any opaque background.
- Menu-like rows use `OptionRow` / `OptionContent` / `OptionHeading`, and segmented choices use `SegmentButton`. Selection is one translucent fill (`FILL`), never `bg-background`.
- Buttons are `MacButton` and choices from a list are `PopUpButton` (`src/ui/primitives.tsx`): flat grey fill, no border, no shadow. A setting keeps its place while it changes; its choices open in a native menu.
- Buttons that open popovers or act at once use `NativePressButton` (`onPressDown`).
- Every visible copy button is `CopyButton` (`src/ui/copy-button.tsx`): it turns into a checkmark, without a toast. Only menu items confirm a copy with one.
- A Coordinator conversation's steps come from its session records, placed between messages by `placeCoordinatorWork` (`src/lib/coordinator-work.ts`). Stored toolcall messages show only for the time before the loaded records.
- Tasks the Coordinator started show in its conversation as one `TaskGroup` where they were started, placed by `placeStartedTasks` (`src/lib/started-tasks.ts`), one row each. A running row's detail is its latest step (`followTaskSteps`), else `taskStanding` (`src/lib/task-standing.ts`): show only what the server reported. Every task's right-click menu is `openTaskMenu` (`src/ui/task-menu.ts`).
- Work traces render only through `WorkTraceDisclosure` (`src/components/WorkTrace.tsx`), and assistant replies, Coordinator's and workers', only through `AssistantReply`.
- Glass on macOS casts the system's own faint shadow: only the `composer` and `palette` presets add a `boxShadow`. Toolbar controls are `capsule` shells; the right tabs sit in the `track` preset.
- A page under the 52 pt bar is `TopBar` + `TopBarScroll` (`src/ui/top-bar.tsx`), fading scrolled content. Back links: `BackButton`; popover icon rows: `MenuActionRow`.
- Form controls (`src/ui/fields.tsx`): `SHEET_INPUT`, `FieldFrame`, `NumberField` + `FieldNote`, `ToggleChip`, `FooterFact`, `PopUpButton look="field"`.
- Before server response, show `SkeletonRows` (never empty/disconnected). Cached bootstrap shows `StartPage` and `暂无项目` at once when messages are cached or absent (`StartupAndModelsSync.test.tsx`).
- `isUnconnectedVendorSource` (`src/lib/accounts.ts`) gates `ModelsSection.tsx`, `pickableModelGroups()`, and `modelChoiceOf()` together.
- Sidebar and right panel animate only via `src/ui/panel-slide.ts` (200 ms, Raycast Agents curves); edge controls move as its `rider`. Never `animateLayout()` them.
- Buttons inside a toolbar capsule are `TOOLBAR_BUTTON` (28 pt in a 36 pt capsule): 4 pt on every side, no gap.
- Every search box is `SearchField` and every empty list is `EmptyState` (`src/ui/search-field.tsx`); every wait is a piece from `src/ui/loading.tsx`.
- Search is nsh `Command`; its items and actions come from `src/lib/search-items.ts`, and an action with a shortcut is bound in `App.tsx` with `overFocused`, or the message box keeps the key.
- Where messages go: clicks→toast, connection/key checks→`ConnectionTest`, load failure→inline retry, failed turn→divider, lost link→pill, approval→`NoticeCard`, question→answers, disk/update→sidebar foot cards, invalid field→beside it.
- Motion takes Raycast Agents' durations and curves: `FoldChevron` for every fold arrow, `animateLayout("fold")` for what it folds, `Appear` for a step arriving in a running trace.
- Text sizes and corners are the names in `nsh.json` `tailwind` (`text-body`, `rounded-row`), greys the `fill` and `line` colours in `tokens.json`, a small label is `Tag`, a yes-or-no question is `confirmed` (`src/ui/confirm.ts`).
- Hover fills arrive at once and fade out over 150 ms (`HOVER_FADE`); the gate lists every allowed hover.

## Native Controls, Forms & References
- On macOS a control is the system's own whenever AppKit has one that looks at least as good, whatever packaging or CI costs. Switch, spinner, scroller, date field and sheet live in the app's crate (`native/src/macos.rs`), are declared in `src/ui/native-controls.tsx`, and are used through `ToggleSwitch`, `Spinner`, `AppScroll`, `MomentField` and `AppSheet`, which also hold the version drawn for other platforms. A sheet appears only when every `Mark` in it is drawn (`MarksShown` in `src/ui/app-sheet.tsx`).
- The crate pins every NSH crate to the version of the `nsh` CLI in `scripts/testing/install-nsh.mjs`; raise both together.
- Tests drive a native control with `app.nativeEvent(testID, "change", …)`.
- Forms are `FormSheet` with `SheetRow`, `SheetHeading`, the `SHEET_INPUT` skin and `SheetButton`, following Raycast Agents' New Automation and Create Project sheets. ⌘↩ confirms. Clear its state right at close.
- A Coordinator question (`ask_user_question` message, `src/lib/pending-question.ts`) is answered in `QuestionPanel` above the composer; while one waits, the composer is its answer field.
- A key the Coordinator asks for (`request_secret` message, `src/lib/secret-card.ts`) is given in its `SecretCard` in the conversation and never blocks the composer; a key pasted into the composer goes to that card, not into a message.
- Before changing a feature, form or card, use the same thing in a reference product by hand and put its picture beside ours in the report. Compare both active and enlarged.

## Composer, Attachments & Right Panel
- The message box is `ComposerEditor` (`src/ui/composer-editor.tsx`, nsh `RichEditor`): only lists form while typing, and `composerDocText` turns the document back into the Markdown that is sent. Enter sends and interrupts, ⌘Enter queues, Shift+Enter continues.
- Voice input is `createVoiceInput` (`src/lib/voice-input.ts`), the only user of `nsh-extra` `Speech`.
- The Coordinator and a task are one `ConversationView` with one `Composer`, each on its own `ComposerDesk`; add behaviour there, never to one of them. `composerShape` picks its shape.
- Pictures, videos, quotes and files render only through `src/components/MessageAttachments.tsx`, in messages and waiting in the composer; opening one goes through `openAttachment`. Ask the server for a resized picture only for JPEG: resizing drops transparency to black.
- A file is one `FileTile` in the composer and in messages: grey paper with its letters, name, type, never a colour per type. A failed file always shows its ×; pressing its tile uploads again.
- Suggested answers and suggested replies are both `ReplyChips` (`src/ui/reply-chips.tsx`): one click sends, ⌘↵ sends the first while the box is empty, and a waiting question hides the replies.
- What a turn used is in the tooltip of its time. A picture named in a reply loads from a path on this Mac or the server's attachments, never from a web address.
- Runner CLI install sheets (`MachinesSection.tsx`) take their URL from `src/lib/remote-url.ts`; when only loopback exists, show the warning and link to `settings("remote")`.
- The Outputs tab lists what `collectOutputs` (`src/lib/outputs.ts`) finds: design pages plus every file in a reply. Its cards are `OutputCard`.
- ⌘T opens the `new-tab` page; "+" opens the menu. Both list `RIGHT_TAB_DEFS`. What a machine offers, and why it does not, comes from `src/lib/machine-surfaces.ts`.

## Icons
- Source of truth: `apps/nsh/scripts/sync-icons.mjs` generates `src/ui/glyph-registry.ts` (Raycast's own set, npm `@raycast/icons`; `lucide-react` redrawn at the same stroke weight only where Raycast has no such icon) and `src/ui/brand-registry.ts` (brand vectors from `simple-icons` plus official 4-color Slack).
- Draw UI icons through `Icon`: 16 by default, 18 in toolbars, 12 for a mark inside something small. There is no weight to pass (`IconSize`).
- Coloured settings tiles are `SettingsIconBadge` (`src/ui/badge-glyphs.ts`): one of its seven skins, never a new colour, on a picture of a concrete object.
- App/connector tiles use `AppBrandTile` with strict 3-tier fallback: `BRAND_REGISTRY` vector → remote/Composio `logoUrl` `<Image>` with `failedLogoUrls` cache → neutral 2-letter monogram.
- In `WorkTraceDisclosure`, icons mark only what needs the owner (question receipts, secret/approval cards) and failures (`work-step-failure-icon`), never routine thinking or tool steps. `TURN_LABEL` and `ROW_LABEL` share `text-muted-foreground/75` (`scripts/gates/nsh-surface-gate.test.mjs`). Only `Run Command` previews its command on the right; MCP/plugin tool queries, counts, and per-step durations live inside `StepCard`. Keep `Find Tools` / deferred tool discovery observable inside expanded `WorkTrace` (coalescing consecutive calls as `查找了 N 次工具` / `Searched tools N times`); hide only transport-layer duplicate ACP wrappers unless failed. A turn of several stages is one `Worked for` disclosure; a lone step, a pure tool group or a stopped command run stands under its own title.

## Shared Domain Reuse
- Usage (`src/lib/usage-model.ts`) mirrors `packages/shared/src/records/daily-usage.ts`, usage outside Cairn included; never read local agent logs.
- Connector catalog (`src/lib/mcp-directory.ts`) joins native + `packages/shared` remote MCP + Composio toolkits (`${host.url}/data/composio/toolkits.json` with bundled fallback), deduplicated and paginated (`PAGE_SIZE = 40`).

## This Computer
- `src/api/this-computer.ts` alone starts and stops what runs here: its own server, or its Runner for a remote server (`runsTasksHere` in the saved host). Quit and sign-out stop it.

## App Updates
- The app updates itself through `nsh/updater` alone: `src/lib/app-update.ts` is the state machine and `src/store/app-store.ts` wires it to `checkForUpdate` / `downloadUpdate` / `installAndRestart` / `installOnQuit`.
- `nsh.json` `updater` names the manifest and the public key the app trusts; the release workflow stamps version and manifest URL at package time.

## Gates
- No new source comments (`comment-source-gate.mjs`).
- Run `nsh check` and `nsh test` on each `*.test.tsx` after edits. CI runs `nsh check` and headless `*.test.tsx` on Linux (`native-client`, including the Rust crate) using the `nsh` pin in `scripts/testing/install-nsh.mjs`; raise both together.
- Composer mentions are `[label](kind:id)` in text (`src/lib/mentions.ts`); show owner text through `mentionsAsText`.
- Find in conversation: draw a new kind of message text with `FindableText` and list it in `findBlocks` (`ConversationPane.tsx`) under the same key.
- **Use it as a new user**: before handing over a change people see, run `vp.mjs drive nsh-native first-run` (`verify-cairn` skill; real windows, empty server), look at its pictures, then try your own flow with a wrong value, a small window and no connection. New steps and problems found go into `journeys/first-run.ts`, which CI walks. Say in the pull request what you tried and what not.
- UI acceptance and its HTML report: `ui-acceptance-report` skill.
