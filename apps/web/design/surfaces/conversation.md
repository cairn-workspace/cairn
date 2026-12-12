# Coordinator conversation and home

The `/app` home: the Coordinator's conversation, its composer, channel glyph, channels and the right-hand panels' shared rules. Reference shots: Claude.ai and Claude Duet (Claude.ai for replies and the composer, Claude Duet for the shell, task references and panels). Everything the Coordinator says sits in its grey bubble in the sans (C31), its one-line handoffs included: `已转给任务 …` reads like any reply. Turn-end markers (`未完成`, `已停止，没有建任务。`, `已停止。停之前已经建了任务 …`) and system notes (who started a merge, which machine a turn ran on) stay status markers in `text-ui` `--text-secondary`.

There is no floating Coordinator launcher or window: the Coordinator lives only on the home route `/app`. The sidebar's `Coordinator` row is the entry; Cmd/Ctrl+J, notification links and question links navigate to the home, and pending questions raise the row's needs-you count. `apps/web/test/no-floating-coordinator.test.ts` fails if a floating Coordinator returns.

## Rules

Scope: `apps/web/src/chief/`, `apps/web/src/detail/`, `apps/web/src/components/chat/`, `apps/web/src/board/home-c`, `apps/web/src/board/narrow-`, `apps/web/src/board/phone-tabs`, `apps/web/src/board/open-composer`, `apps/web/src/board/loading-composer`, `apps/web/src/board/setup-prompt`, `apps/web/src/board/attention-title`, `apps/web/src/board/needs-you`, `apps/web/src/board/rel-time`, `apps/web/src/board/reply-delivery`, `apps/web/src/board/status-words`, `apps/web/src/board/made-`, `apps/web/src/board/notify-`, `apps/web/src/board/quota-notice`, `apps/web/src/board/claude-login-banner`, `apps/web/src/board/devin-login-banner`, `apps/web/src/board/antigravity-login-banner`, `apps/web/src/board/stop-and-done-confirm`, `apps/web/src/board/use-narrow`, `apps/web/src/routes/board-page`, `apps/web/e2e/chief-`, `apps/web/e2e/chat-`, `apps/web/e2e/composer-`, `apps/web/e2e/agent-identity`, `apps/web/e2e/coordinator-`, `apps/web/e2e/home-composer`, `apps/web/e2e/made-`, `apps/web/e2e/mobile-narrow`, `apps/web/e2e/attachment-strip`, `apps/web/src/board/artifact/viewers/media-lightbox`, `apps/web/e2e/media-lightbox`, `apps/web/e2e/message-file-open`, `apps/web/e2e/notify-`, `apps/web/e2e/page-scroll`, `apps/web/e2e/hotkeys`, `apps/web/test/chief-`, `apps/web/test/composer-`, `apps/web/test/bubble-runs`, `apps/web/test/segments-`, `apps/web/test/chat-markdown`, `apps/web/test/connection-state`, `apps/web/test/approval-card`

| Id | Rule | Check |
|---|---|---|
| C11 | A pending choice question or approval is one non-collapsible card where it was asked: the question in the sans (`text-body`), numbered rows with descriptions, the first tagged `推荐` and never preselected, an Other input and Skip. Without options it is a plain bubble, unless forwarded from a task: then always the card, source task above, no Skip. | G `e2e/chief-home-questions.spec.ts` |
| C33 | A question card means the Coordinator stopped and waits; suggested replies are only its guess at your next line, faint pills under the last reply that stay while you type, send their full text on click and go once a message is sent. Never both: while a question is pending, the suggested replies are hidden. | G `e2e/chief-quick-replies.spec.ts` |
| C13 | Below 640px the Coordinator home shows what the desktop shows, rearranged, nothing more: the top floats the menu, the channel glyph and name, and the trace button only while the run log has problems; the bottom tab bar is `对话` plus the drawer's sections (`详情`, `电脑`, `高级`), `详情` carrying the needs-you count; the panel draws no second row of tabs. | G `e2e/chief-home-narrow-shell.spec.ts` |
| C14 | The task thread panel is the conversation, not a dashboard: head, transcript, composer; no stepper, dashboard card or extra footer between them. | H |
| C26 | The Coordinator chat renders only messages, cards, exception alerts and status alerts; tool calls and their traces (including legacy helper/subagent rows such as the retired `chief-subagent-progress` strip) stay out of chat transcript rows, except `show_diff` and `show_chart`, whose result is part of the reply. A row kind not classified in `CHIEF_ROW_CLASS` does not render. | G `test/no-subagent-progress-strip.test.ts`; `tsc` exhaustiveness of `src/chief/chief-row-kinds.ts` |
| C16 | A message carries no agent label; an agent mention in an old message is its name in plain text. | G `e2e/agent-identity-chip.spec.ts` |
| C31 | Both sides are one `MessageBubble` in the sans at the owner's size: the owner's on the sand `--bubble-fill`, a Coordinator reply on the grey `--reply-bubble-fill`, no serif left. Prose, headings and lists of any length share one grey bubble; only top-level code (file or language named top-left), mermaid diagrams, tables and other block surfaces stand outside it. | M `e2e/chief-reply-bubbles.spec.ts` (C31 test) |
| C18 | After sending, the user's message and the reply's start are in the viewport; a jump-to-latest control appears after scrolling away. | M `e2e/chief-home-follow-send.spec.ts` |
| C32 | A failed, retrying, parked, blocked or quota-held step or turn inside a conversation is one `NoticeLine` (`components/chat/notice-line.tsx`): icon, short plain reason, guidance behind the info tip, `详情` or quiet fix links; above the composer it is one `ComposerNotice` card; no file draws its own status row. | G `test/notice-line-reuse.test.ts` |
| C46 | A reply table fits the reply column: columns share the width; a cell within its share (4rem to 7rem) stays on one line, longer text wraps (a path after `/`, a 20-character token anywhere), never a short word mid-word. A table whose columns cannot fit at 4rem scrolls sideways in its own surface at 10rem columns; never the page. | M `e2e/chief-reply-bubbles.spec.ts` (C46 tests) |
| C54 | Chat body text, in both bubbles and in the composer, is 14px on a 22px line (`chat` in the frontmatter, `CHAT_BODY_CLS`). | M `test/design-vocabulary-rules.test.ts` (C54), `e2e/chat-text-column.spec.ts` |
| C55 | A bare web link in a reply reads as a short citation, its host and last path part cut in the middle at 40 characters, with the full URL as its `title`. | M `test/design-vocabulary-rules.test.ts` |
| C56 | Reply text and typing dots start 16px in; composer text starts 10px after the +, set 14px in; a bubble or composer list hangs, nothing under its markers; every mirror glyph sits on its caret; the typing bubble is a one-line reply's size; the send control is one 28px box centred on the last text line. | M `e2e/chat-text-column.spec.ts` (C56) |
| C57 | A file named in a reply opens in the file panel, never a dialog: Markdown reads rendered with the panel's `预览 / 源码` switch, other text shows numbered lines, HTML, CSV and PDF use the panel's viewers, anything else says `无法预览，下载查看`. Runner failures show one `FileNotice`. Each opening starts at `预览` and rereads the file (owner decision 2026-12-12). | M `e2e/message-file-open.spec.ts` (C57) |
| C58 | An image, video or audio file opened from a conversation opens in place in one full-window overlay (`MediaLightbox`, after Paseo), never the file panel: `--lightbox-scrim` backdrop, name left, `DeckPager`-style tools right; an image fits, zooms (tools, pinch, double-click) and pans by drag; video and audio use the browser's controls. Esc, close or a backdrop click closes it. | M `e2e/media-lightbox.spec.ts` |

## Shell and top bar

- Pane header (Rex's): 34px on the sheet itself, no band and no rule under it. The thread's 14px glyph sits 12px from the sheet's left edge and the `h1` title (Coordinator or the project name, `text-ui` 500 `ink`) follows it, centred 17px below the sheet top (the corner line). Right side: `PANE_ICON_BTN` icon buttons (`ink-3` at rest, `ink-2` on hover, press and open), the last one centred 18px from the sheet's right edge: the trace trigger (ScrollText, only while the run log has problems and the drawer is closed) and the drawer toggle (PanelRight, `aria-expanded`, the toggled-on 15% plate while the drawer is open). The conversation list starts under the header with a 24px top and bottom scroll fade (C50).
- Drawer `高级` tab (`board/home-c.tsx`, owner pick 2026-12-11, `分组小标题`): one list of drawer rows in three groups under the Details tab's section labels (`DRAWER_SECTION_LABEL`): `这个对话` on the Coordinator or `这个项目` on a project (`模型`, `图标`, and on a project `分组`), `记录` (`记忆`, `定时`, `成果`, `运行记录`) and `管理` (`设置` or `项目设置`, and on a project `归档` / `取消归档`). Each row kind ends in its own trailing part. A value row (`模型`, `图标`, `分组`) shows the current value (the model's mark and name, the glyph, the group or `未分组`) with the up/down chevron, and the whole row opens its picker in place: a popover beside it, the model at 640px and below as the composer's bottom sheet. A row that goes elsewhere shows its count when it has one (`记忆` above zero, `成果`) and the right chevron, never a bare `查看`. Failed runs in the log are an alert on `运行记录`, not a count: `CircleAlert` and `{n} 条异常` in `--destructive` at 500. `归档` is an action in body ink with nothing after it. With no model source connected `模型` reads `接入模型来源 ›` and goes to Settings → 模型; while the conversation's model loads, the row holds its place with a skeleton (A4). The phone's `高级` tab is the same list on 44px rows.
- Channel glyph (`CoordinatorGlyph` in chief/chief-status-mark.tsx): the Coordinator's spiral before the channel name carries its state (busy while a turn works, the ask and offline forms); in the conversation's header it reads a failed turn as idle (`inChat`, `chatMarkView`), the chat's marker being the one failure notice, while the sidebar row shows the X.
- Composer notices (ComposerNotice, components/chat/composer-notice.tsx): render at most one banner above composer in priority order (connection lost > Coordinator 暂时不可用 > queue-wait > setup/provider guides like 接入模型来源后就能发消息 / 连接一台执行机), using bg-card, --radius-card, --e1, --waiting-ink or destructive.

## Coordinator channels

- Main (/app) and project channels (/app?project=<id>&chat=1) follow apps/server/AGENTS.md; channel_messages reads peer project context while create_todo dispatches tasks.
- Empty fresh channels open with a Coordinator greeting turn ({时段}好，{name}。你想让我做什么？ or {name}，你想在 {project} 里做什么？) plus fixed chips (做个计划, 接一个仓库, 接着最近的活); archived channels show no greeting and no chips.

## Messages and bubbles

- User bubbles (UserMessageBubble, data-slot="user-bubble"): right-aligned, flat sand --bubble-fill, --radius-window (18px), padding 8px 16px, min(85%, 42rem).
- Assistant bubbles (MessageBubble, components/chat/message-bubble.tsx): --reply-bubble-fill, text-ui, CHAT_BODY_CLS, max-w-chat, grouped via chief/bubble-runs.ts (--radius-tile inside run, --radius-window outer corners). No avatar column, no dedicated agent label/dot (C16).
- One text line: reply text, typing dots, and contenteditable="plaintext-only" composer (overlay/plain-editor.tsx) align their first text column 16px inside their container. Markdown renders via lib/markdown.ts (marked); copy action (.chat-copy in app.css) reveals on hover/focus (always visible on touch).
- Markers & dividers: time separators (TimeDivider, chief/time-dividers.ts, components/chat/message-time.tsx, 今天 15:42) use hairline --border; turn boundaries and failed turns (没完成：<title>, turnErrorCopy / turnErrorKind) render centered hairline rules in --text-secondary with CircleAlert.
- Files & Artifact panel: sent file chips render as 122px composer-attachment-tile.tsx cards (board/file-tile.tsx, components/file-type-icon.tsx); clicking a document opens ArtifactHost / board/artifact/artifact-panel.tsx (clamp(440px,46%,760px), single-row head apps/web/design/surfaces/chrome.md, vendor-open-design/viewers/); clicking an image, video or audio file opens board/artifact/viewers/media-lightbox.tsx in place (C58).
- Reply blocks: show_diff (diff glance card <=10 lines, file glyph, open-in-panel link, one-sentence note) and show_chart (bar/line chart in prose width, pill readout, fallback table) render inline in the reply and degrade to plain text on IM.

## Task references and chips

- Task mentions stay inline prose (TaskWord, detail/segments.tsx, text-ui, StatusGlyph using --running, --tint-wait-ink, --tint-fail-ink, --menu-hover, 等「…」). Never print raw #n alone (C15).
- Newly started tasks in one turn hang on TaskTrunk (chief/chief-task-trunk.tsx, chief-task-started, 已建任务) above the reply bubble via chief/task-ref-signal.ts.

## Composer

- One-row composer on the page in the popover fill with the resting edge (`--composer-fill` = `--popover` at L1 `--e1`: a hairline on every side and a 2px drop, not the floating popover edge; the 12px card radius, V33); focus shows the caret only. + tools menu and model chip (chief/composer-model-chip.tsx: 跟随项目默认, 常用模型, 只改这个对话，下一轮起生效). Send is a 28px plate: a quiet `ink-2` glyph while there is nothing to send, the accent (primary) once there is; the narrow round face takes the accent too. Stop and Send share button weight and bottom baseline alignment.
- Sending shows the user bubble immediately at reduced opacity with retry/withdraw (未发送 · 重试, 撤回) on failure.
- Quick-reply chips are Rex secondary capsules (tonal fill, no outline, 28px) above the composer when present and vanish behind active questions (C33). Toasts stack bottom-right 16px from edge using popover + text-ui.

## Trace & Live run

- Run log (RunTraceDialog / RunTraceView in RouteDialog, trigger ScrollText, C27) holds full step execution (DurationStrip, StepText, TraceGroup, TraceRows, WorkTrace, Export JSON). A failure is red once per region: the run row's ✕ (its status word sits in the ink-2 meta line, no chip) and the DurationStrip segment; the scope picker's 异常 n count, the detail head's status, step verbs, the inspector state and the error block stay ink-2 or foreground.
- Code block (detail/chat-markdown.tsx): 展开 opens an L (640px) DialogShell with the 18px title and copy as the header's icon action (C27); the code sits straight on the dialog face, no inner frame and no 完成 foot (Escape, ✕ or the backdrop close it).
- Tool calls stay out of chat rows (C26); tool activity only shows in task threads (TraceGroupSummary, components/chat/trace-parts.tsx, 36px hairline rows on 12px --radius-card cards).
- While Coordinator works, a bare typing-dot row / LiveRow variant="chief" shows status and elapsed time after 5s; --chat-end-space (32px pb-8) in FadeScrollerViewport keeps space above the composer. Replies arrive whole without token streaming (owner decision 2026-12-01).

## Questions and approvals

- Coordinator questions (C11): QuestionCard (chief/question-card.tsx, chief/chief-question.tsx, the composer's material, min(60dvh,560px), 40px option rows grouped by space with no dividers and no rule above the foot, 跳过 as a secondary capsule, the go button the send's accent plate, digit/arrow navigation, 推荐 badge, 跳过 with 5s undo, 输入你自己的回答…). Non-blocking: parked after 70s, closed by ordinary user message (已在对话里回复), settled into hairline QuestionReceipt (chief/question-answered-line.tsx). Deep-linked via questionHitHref (board/message-jump.ts, msg=<requestId>).
- Approval card (chief/approval-card.tsx): NoticeBanner (waiting tone; its footer is grouped by space, no rule) with one-sentence title, 1-line context, 5-line clamped quote block (展开全文 · 共 N 行), 原始参数 toggle, and reversed action buttons (approve rightmost default). Collapses to NoticeLine layout="separator" receipt with 详情 link.

## Live updates stay put (C23)

Settling messages never unmount/remount or shift offsets above them (e2e/chief-live-stability.spec.ts, e2e/live-stability.ts).

## Stream and stone-language components

- ToneGlyph (components/tone-glyph.tsx): status glyphs (waiting, review, destructive, running, idle ink-2, resolved ink-3; spiral never encodes state).
- Prototypes & helpers (design/prototypes/): StoneGroup, ThreadCard, ThreadRow (flush aligns without glyph gutter, C3), BulkBar, PermissionCard, PlanApproval, PrBar, Greeting (voice-greeting text-greeting), TitleMenuTrigger (voice-title text-title / pane 28px text-ui 600 + KeyedMenuContent).

## Narrow, phone, and archived layouts

- Under 640px (C13): 46px round left drawer trigger, then the channel glyph and name on a subtle 32px caption pill centred on it, the 46px trace button at the top right only while the run log has problems; bottom 66px pill (对话 | 详情 | 电脑 | 高级) on popover/e2, every drawer pane between the top row and the pill with no close (对话 closes it), composer 20px above pill. Touch shows message actions on tap.
- Archived view replaces composer with a 46px bar at the composer's L1 `--e1` (这个项目已归档。取消归档后才能发消息。 + 取消归档 button) and disables Tasks + (这个项目已归档。取消归档后才能修改。).
