# Cairn Native (`apps/nsh`)

Phone: `src/mobile/AGENTS.md`. **Feature map & UI index**: `node scripts/testing/nsh-feature-map.mjs list|show <id>|shots <id>` (update `feature-map/map.ts` on page edits; gate and walk in CI); `apps/nsh/ui-index.json` via `node apps/nsh/scripts/generate-ui-index.mjs` (`nsh-ui-index.test.mjs`).

## Floating Surfaces, Press Feedback & Menus
- Shadow, glass, popup windows and press fills come only from `src/ui/surface-tokens.ts` and `src/ui/floating-primitives.tsx` (`scripts/gates/nsh-surface-gate.test.mjs`).
- Popovers (`src/ui/anchored-popover.tsx`) are `FloatingWindow` + `FloatingSurface` on macOS and in popups, `PopoverRoot` elsewhere; tooltips are `FloatingWindow`; search and `/`/`@` lists use `palette`. All use `GLASS`: no border/fill on macOS; `GlassFill` elsewhere (menus `frosted`), opaque in popups.
- No glass on glass: `SearchField` turns plain inside a `FloatingSurface` (`OnGlass`), and the same gate fails on any other glass shell inside one.
- Popups appear and disappear in one frame, without fade, slide or scale (`src/lib/window-animation.ts` turns off AppKit's zoom). The attachment stack and media viewer move with springs, and the question card and other in-page panels open and close through `Reveal` (`src/ui/reveal.tsx`, 200 ms).
- The composer is glass with the transcript scrolling beneath it: keep its dock free of any opaque background.
- Menu-like rows use `OptionRow` / `OptionContent` / `OptionHeading`, and segmented choices use `SegmentButton`. Selection is one translucent fill (`FILL`), never `bg-background`, a hole in dark mode.
- Type size, icon size, row pitch and selection follow Raycast Agents; layout stays Cairn's own (the model picker keeps its two columns).
- Buttons are `MacButton` and choices from a list are `PopUpButton` (`src/ui/primitives.tsx`): flat grey fill, no border, no shadow. A setting keeps its place while it changes; its choices open in a native menu.
- Buttons that open popovers or act at once use `NativePressButton` (`onPressDown`).
- Every visible copy button is `CopyButton` (`src/ui/copy-button.tsx`): it turns into a checkmark, without a toast. Only menu items confirm a copy with one.
- A Coordinator conversation's steps come from its session records, placed between messages by `placeCoordinatorWork` (`src/lib/work-trace.ts`). Stored toolcall messages show only for the time before the loaded records.
- Tasks started by Coordinator render as one `TaskGroup` (`src/components/TaskGroup.tsx`) via `placeStartedTasks` (`src/lib/started-tasks.ts`); detail comes from `followTaskSteps` or `taskStanding` (`src/lib/task-standing.ts`). Context menu: `openTaskMenu` (`src/ui/task-menu.ts`).
- Work traces render only through `WorkTraceDisclosure` (`src/components/WorkTrace.tsx`), and assistant replies, Coordinator's and workers', only through `AssistantReply`.
- Glass on macOS casts the system's own faint shadow, which is all Raycast Agents shows: only the `composer` and `palette` presets add a `boxShadow`. Toolbar controls are `capsule` shells, the same on the left and the right of the window. The right tabs sit in the `track` preset.
- A page under the 52 pt bar is `TopBar` + `TopBarScroll` (`src/ui/top-bar.tsx`), fading scrolled content. Back links: `BackButton`; popover icon rows: `MenuActionRow`.
- Form controls (`src/ui/fields.tsx`): `SHEET_INPUT`, `FieldFrame`, `NumberField` + `FieldNote`, `ToggleChip`, `FooterFact`, `PopUpButton look="field"`.
- Async lists (`src/lib/async-list-state.ts`): `SkeletonRows`/`LoadingLine` while loading, empty only once settled. Cached bootstrap shows `StartPage`/`暂无项目` (`StartupAndModelsSync.test.tsx`).
- `isUnconnectedVendorSource`/`isNonRunnableModelSource` (`src/lib/accounts.ts`) gate model lists/choice on `runnable`.
- Sidebar and right panel animate only via `src/ui/panel-slide.ts` (200 ms, Raycast Agents curves); edge controls move as its `rider`. Never call `animateLayout()` for panel toggles.
- Buttons inside a toolbar capsule are `TOOLBAR_BUTTON` (28 pt in a 36 pt capsule): 4 pt on every side, no gap.
- A form's `PopUpButton` is as wide as its value, at the right edge; the row's hint explains the value.
- Every search box is `SearchField` and every empty list is `EmptyState` (`src/ui/search-field.tsx`); every wait is a piece from `src/ui/loading.tsx`.
- Search is nsh `Command`; its items and actions come from `src/lib/search-items.ts`, and an action with a shortcut is bound in `App.tsx` with `overFocused`, or the message box keeps the key.
- Where messages go: clicks→toast, connection/key checks→`ConnectionTest`, load failure→inline retry, failed turn→divider, lost link→pill, approval→`NoticeCard`, question→answers, disk/update→sidebar foot cards, invalid field→beside it.
- Motion takes Raycast Agents' durations and curves: `FoldChevron` for every fold arrow, `animateLayout("fold")` for what it folds, `Appear` for a step arriving in a running trace.
- Hover fills arrive at once and fade out over 150 ms (`HOVER_FADE`); the gate lists every allowed hover.

## Native Controls, Forms & References
- On macOS prefer AppKit controls whenever they look at least as good. Switch, spinner, scroller, date field and sheet live in `native/src/macos.rs` and `src/ui/native-controls.tsx` (`ToggleSwitch`, `Spinner`, `AppScroll`, `MomentField`, `AppSheet`). Sheets wait for every `Mark` (`MarksShown` in `src/ui/app-sheet.tsx`).
- The crate pins every NSH crate to the version of the `nsh` CLI in `scripts/testing/install-nsh.mjs`; raise both together.
- Tests drive a native control with `app.nativeEvent(testID, "change", …)`.
- Forms are `FormSheet` with `SheetRow`, `SheetHeading`, the `SHEET_INPUT` skin and `SheetButton`. ⌘↩ confirms. Clear its state right at close.
- A Coordinator question (`ask_user_question` message, `src/lib/pending-question.ts`) is answered in `QuestionPanel` above the composer; while one waits, the composer is its answer field.
- A key the Coordinator asks for (`request_secret` message, `src/lib/secret-card.ts`) is given in its `SecretCard` in the conversation and never blocks the composer; a key pasted into the composer goes to that card, not into a message.
- Where code is, `CodeSourceField` asks: optional in the New Project sheet, and in the `CodeCard` (`request_project_code`).
- Before changing a feature, form or card, use the same thing in a reference product by hand and put its picture beside ours in the report. Compare both active and enlarged: macOS greys glass in inactive windows.

## Composer, Attachments & Right Panel
- The message box is `ComposerEditor` (`src/ui/composer-editor.tsx`, nsh `RichEditor`): only lists form while typing, everything else stays plain text, and `composerDocText` turns the document back into the Markdown that is sent. Enter sends, Shift+Enter continues.
- Voice input is `createVoiceInput` (`src/lib/voice-input.ts`), the only user of `nsh-extra` `Speech`; an engine of our own (#6328) goes behind it. The button shows only where `Speech.available()`.
- Every box you type a message into is `SharedComposerShell`: the composer, side chat, task threads and, through `InlineComposer`, the boxes beside selected text and beside an annotated place. All are the composer's glass; over someone's page it only takes a tint (`glassOverPage`). The owner fixed this look: change it only when they ask (`scripts/gates/nsh-composer-lock.test.mjs`).
- Notes on a page or picture live on the server (`/api/teams/:id/artifact-notes`); `src/store/app-store/artifact-notes.ts` mirrors the drafts of the open conversation into `pendingAttachments`. `AnnotatedPage` hosts the page, `ANNOTATE_LAYER` draws outline and pins inside it, and both speak only through `src/lib/annotate-page.ts`. What floats over someone's page uses the flat `page` surface: glass takes the page's colours and the words get lost.
- The composer is one 38 px row while its words fit and turns into two rows, text above controls, when they do not (`composerNeedsTwoRows`). The model button shows model and effort.
- Pictures, videos, quotes and files render only through `src/components/MessageAttachments.tsx`, in messages and waiting in the composer; opening one goes through `openAttachment`. Ask the server for a resized picture only for JPEG: resizing drops transparency to black.
- A file is one `FileTile` in the composer and in messages: grey paper with its letters, name, type, never a colour per type. A waiting file's round × shows on hover and focus, always on a failed one; pressing that tile uploads again.
- Suggested answers and suggested replies are both `ReplyChips` (`src/ui/reply-chips.tsx`): one click sends, ⌘↵ sends the first while the box is empty, and a waiting question hides the replies.
- What a turn used is in the tooltip of its time. A picture named in a reply loads from a path on this Mac or the server's attachments, never from a web address.
- Panels that switch by tab or filter keep a fixed height and scroll inside.
- Runner CLI install sheets (`MachinesSection.tsx`) take their URL from `src/lib/remote-url.ts`; when only loopback exists, show the warning and link to `settings("remote")`.
- A web app a task made (`todo.app`) runs on the task's computer: the server owns its state, the runner its process. `TaskAppCard` is the one card for it (reply, Outputs) and `TaskAppTab` shows every state; an open tab renews the lease (`followTaskApps`), and only the computer that runs it can open it (`runsHere`).
- The Outputs tab lists what `collectOutputs` (`src/lib/outputs.ts`) finds: design pages plus every file in a reply. Its cards are `OutputCard`.
- ⌘T opens the `new-tab` page; "+" opens the menu. Both list `RIGHT_TAB_DEFS`. What a machine offers, and why it does not, comes from `src/lib/machine-surfaces.ts`.

## Icons
- Source of truth: `apps/nsh/scripts/sync-icons.mjs` generates `src/ui/glyph-registry.ts` (`@raycast/icons` + matched `lucide-react`) and `src/ui/brand-registry.ts` (`simple-icons` + Slack).
- Draw UI icons through `Icon`: 16 by default, 18 in toolbars, 12 for a mark inside something small. The stroke weight belongs to the set, so `IconSize` lists the sizes and there is no weight to pass.
- Coloured settings tiles are `SettingsIconBadge`; `src/ui/badge-glyphs.ts` draws each tile whole. A tile picks one of its seven skins (never a new colour), pictures a concrete object, and tints the picture with the skin's ink.
- App/connector tiles use `AppBrandTile` with strict 3-tier fallback: `BRAND_REGISTRY` vector → remote/Composio `logoUrl` `<Image>` with `failedLogoUrls` cache → neutral 2-letter monogram.

## Shared Domain Reuse
- Usage analytics (`src/lib/usage-model.ts`) mirrors `packages/shared/src/records/daily-usage.ts`.
- Usage outside Cairn comes from the server's daily usage (`outside`, `machines`); never read local agent logs.
- Connector catalog (`src/lib/mcp-directory.ts`) joins native + `packages/shared` remote MCP + Composio toolkits (`${host.url}/data/composio/toolkits.json` with bundled fallback), deduplicated and paginated (`PAGE_SIZE = 40`).

## This Computer
- `src/api/this-computer.ts` starts/stops what runs here (server or remote Runner via `runsTasksHere`); quit/sign-out stop it.

## App Updates
- `nsh/updater` (`app-update.ts`, `app-store.ts`), `appUpdateSettingsSummary`, `appUpdateTooltip`, `UpdateProgressRing`, `NoticePill`; downloads in background, installs at quit; manifest/key in `nsh.json` `updater`.

## Typography & Gates
- Typography (`scripts/gates/nsh-typography-gate.test.mjs`): `src/ui/typography-tokens.ts` and `src/ui/reply-markdown-styles.ts`. Integer scale only; `>=20px` titles/metrics pair tight leading with negative tracking; 680px reading column, 15/24 prose vs 13/18 traces, 13px inline code, tabular nums, non-breaking units, optical CJK centering, proximity spacing outside `SheetCard`.
- Run `nsh check` and `nsh test` on each `*.test.tsx` after edits. CI runs `nsh check` and headless `*.test.tsx` on Linux (`native-client`, including the Rust crate) using the `nsh` pin in `scripts/testing/install-nsh.mjs`; raise both together.
- Mentions are `[label](kind:id)` in text, read and written only by `packages/shared/src/mentions.ts`; composer, sent messages, and assistant Markdown replies draw them with `MentionChip` / `SentMention` (`EntityHover`), copied text goes through `mentionsAsText`. `TaskGroup` rows carry `EntityHover`; `thread-report` attaches snapshot context to the following assistant reply and renders a compact `MentionChip` strip only when no assistant reply follows. `modelNamedByOwner` (server) makes an @-named model the one a dispatched task runs on.
- Find in conversation: draw a new kind of message text with `FindableText` and list it in `findBlocks` (`ConversationPane.tsx`) under the same key.
- **Use it as a new user**: run `vp.mjs drive nsh-native first-run` (`verify-cairn`), inspect screenshots, try wrong value, small window and offline; record new steps in `journeys/first-run.ts`.
- UI acceptance and its HTML report: `ui-acceptance-report` skill.
