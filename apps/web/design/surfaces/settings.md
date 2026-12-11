# Settings, forms and the models pages

The settings surface and the page patterns every settings-like page (resources, team, project) composes. A new page composes these pieces first and does not build its own cards, empty states, or forms inside the page. All pieces live in `src/components/`; all values go through tokens and the type steps.

## Rules

Scope: `apps/web/src/settings/`, `apps/web/src/components/settings/`, `apps/web/src/components/providers/`, `apps/web/src/components/model-select-core`, `apps/web/src/resources/`, `apps/web/src/usage/`, `apps/web/src/pages/`, `apps/web/src/routes/account-page`, `apps/web/src/routes/im-page`, `apps/web/src/routes/machine-authorize-page`, `apps/web/src/routes/remote-access-page`, `apps/web/src/routes/usage-page`, `apps/web/e2e/settings-`, `apps/web/e2e/provider`, `apps/web/e2e/picker-filter`, `apps/web/e2e/usage-`, `apps/web/e2e/account-`, `apps/web/e2e/skills-`, `apps/web/e2e/skill-`, `apps/web/e2e/secret-`, `apps/web/e2e/machine-authorize`, `apps/web/e2e/storage-unavailable`, `apps/web/e2e/theme-toggle`, `apps/web/test/usage-`, `apps/web/test/upstream-model-groups`, `apps/web/test/computer-auth-scope`, `apps/web/test/account-`, `apps/web/test/settings-density`, `apps/web/test/antigravity-subscriptions`, `apps/web/test/bulk-secret-parse`, `apps/web/test/access-identity`

| Id | Rule | Check |
|---|---|---|
| C20 | A model is named with its provider wherever it is picked or shown as the pick. | G `e2e/picker-filter.spec.ts` |
| C22 | A diagnostic action opens a small popover on click (spinner, what is checked) that switches in place to the result; no persistent check status, no reflow, no toast. | G `e2e/provider-test-connection.spec.ts`, `e2e/settings-mcp-recheck.spec.ts` |
| C30 | A settings nav entry earns its place with at least three rows of its own; a section with one or two controls joins the section they belong with as a titled group, and its old link redirects there. | M `test/settings-density.test.ts` |
| C47 | A settings row shows its label, its control and at most a status line (a time, a state, a blocked permission); it carries no helper or description sentence, and a section and the danger zone carry none either. | M `test/settings-row-status.test.ts`: no `hint`/`description` on a row, every `status=` pinned per file |

## Settings list

- Pieces live in src/components/settings-list.tsx and src/components/profile-card.tsx (ProfileHeader, SettingsHeader: 56px white avatar + text-title 600 + subtitle).
- Window: the settings nav sits on the L0 window face (`canvas`) and the content on one sheet (`background`, `--sheet-edge`); nothing draws a line between them, under the nav search or under the narrow header. Nav rows reuse the sidebar row pieces (`SIDEBAR_ICON` bare glyph slot, `SIDEBAR_ROW_CURRENT` capsule, `data-slot="settings-nav-row"` in the shared hover/press block of `styles/app.css`); group headings are text-caption 500 ink-2 set off by space. The nav search is Rex's tinted capsule (`--search-field`, no edge, focus ring kept) and its result rows are Enter targets like ⌘K (`data-slot="search-row"`).
- Card & rows: SettingsCard is the `group` tint (`bg-group`, 3% ink step on the sheet, as Rex Settings groups), --radius-card, no ring, no shadow and no lines between its SettingsRow items (min 52px tall, 16px x-padding, SETTINGS_ROW_CLS, optional InfoTip ?). Lists inside it (resources, skills, machines, models) separate rows by space and hover fill only. Search fields on settings pages use `SEARCH_CAPSULE_CLS` from `components/ui/input-group.tsx`.
- Controls: 32px line-ringed inputs/selects (SETTINGS_SELECT_TRIGGER_CLS, FORM_CONTROL_CLS), SettingsSegmented, and ToggleSwitch (--switch-on/--switch-off). Account/project delete uses SettingsDangerZone (variant="destructive") at page bottom; sub-object detail pages (设置 / 技能 / <name>) use quiet 删除 (text-destructive) header action and show imported source (owner/repo).

## Forms, Segmented Controls & Pickers

- Forms (src/components/form-layout.tsx): FormStack (vertical, 16px gap, max-w 520px), FormField (500 text-ui label + control + text-ui ink-2 help), FormActions (right-aligned secondary 取消 + `variant="primary"` commit, both `DIALOG_BUTTON`; a disabled primary uses secondary at 50% + --text-faint + --border instead of opacity fade).
- Segmented (src/components/segmented.tsx): SegmentedTabs (tablist/tab) vs SegmentedRadio (radiogroup/radio). Track is a 32px `tonal` capsule (2px inset); the active option is the selection capsule (`--select-fill` + `--select-edge`) on a pill that glides between options; keyboard :focus-visible draws inset 2px --focus-ring (outline-offset: -2px on [data-segmented="option"]); falls back to dropdown when labels overflow..
- Pickers & Grouping (C19, C20): pickers with >10 options render filter-as-you-type (components/filter-picker.tsx, 输入可筛选, skipped on pointer: coarse). The filter field is Rex's tinted capsule (`--search-field`, no rule under it), and the highlighted row is the Enter target: solid `primary` with white ink, as in ⌘K. Model pickers always show provider · model. Provider selectors group 40px rows under text-caption 500 ink-2 headings.
- Routing, Diagnostics & Completeness (C22, C25, V30): QuotaRow / RoutingGraph two-column routing view; verify/test actions open CheckResultPopover showing 未验证 / 可用 / 验证失败 / 登录失效; hide single-choice inert selectors (resources/thinking-level-select.tsx); controls span their row width.
