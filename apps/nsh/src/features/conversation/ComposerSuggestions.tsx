import { barHeight, isPhone } from "../../lib/phone";
import { cleanup, computed, effect, type JSX, type ScrollRef, signal, untracked, View } from "nsh";
import { exitSuggestion, replaceSuggestion, type RichEditorSession, setSuggestionOpen } from "nsh/base";
import { t } from "../../i18n";
import { deviceName } from "../../lib/format";
import { matchSuggestions, type Mention, startsMention, stepSuggestion, type Suggestion } from "../../lib/mentions";
import { type ListMetrics, rowTop, wholeRowsHeight } from "../../lib/option-list";
import { sortTodosByRecencyDesc } from "../../lib/recency-order";
import {
  activeProjects,
  activeTodos,
  activeView,
  appNeedsLogin,
  appTrouble,
  bootstrapData,
  connectedApps,
  favoriteModelRows,
  loadSettingsSection,
  loginApp,
  openSettings,
  pickableModelGroups,
  pickAndUploadFiles,
  pickAndUploadImages,
  searchOpen,
  setRightTab,
  stopActiveRun,
} from "../../store/app-store";
import { AppScroll } from "../../ui/app-scroll";
import { SUGGESTION_KEYS, type SuggestionKey } from "../../ui/composer-editor";
import { FloatingSurface } from "../../ui/floating-primitives";
import { Icon } from "../../ui/icons";
import { MentionIcon, modelMentionId } from "../../ui/mention-icon";
import { OptionDetail, OptionDivider, OptionHeading, OptionRow } from "../../ui/option-row";
import { Tag } from "../../ui/primitives";
import { OPTION_ROW } from "../../ui/surface-tokens";
import { renameCurrentTask } from "../../ui/task-menu";
import { openFind } from "./ConversationFind";

const commandsGroup = () => t("composerSuggest.group.commands");
const TOP_CLEARANCE_PX = 60;
const MAX_LIST_PX = 292;
const PAD_PX = 8;
const STARTING_MODELS = 3;
const LIST_METRICS: ListMetrics = { row: OPTION_ROW.heightPx, divider: OPTION_ROW.dividerPx, pad: PAD_PX, heading: () => OPTION_ROW.headingPx };

interface Row extends Suggestion {
  icon: () => JSX.Element;
  mention?: Mention;
  insert?: string;
  login?: () => void;
  run?: () => void;
}

const glyph = (name: string) => () => <Icon name={name} size={OPTION_ROW.iconPx} tone="fg" />;

const mentions = (mention: Mention) => ({ mention, icon: () => <MentionIcon mention={mention} size={OPTION_ROW.iconPx} /> });

const skillRows = (): Row[] =>
  (bootstrapData()?.skills ?? []).flatMap((skill) =>
    skill.id && skill.name
      ? [
          {
            id: `skill-${skill.id}`,
            group: t("composerSuggest.group.skills"),
            label: skill.name,
            detail: skill.description?.replace(/\s+/g, " ") ?? "",
            blocked: skill.enabled === false ? t("composerSuggest.skillDisabled") : undefined,
            ...mentions({ kind: "skill", id: skill.id, label: skill.name }),
          },
        ]
      : [],
  );

const modelRows = (searching: boolean): Row[] => {
  const pickable = pickableModelGroups().flatMap((group) => group.models.map((model) => ({ ...model, from: group.label })));
  const same = (a: { provider: string; modelId: string }, b: { provider: string; modelId: string }) => modelMentionId(a) === modelMentionId(b);
  const usual = favoriteModelRows().map((fav) => ({
    provider: fav.provider,
    modelId: fav.modelId,
    label: fav.label,
    from: fav.available ? fav.providerLabel : "",
  }));
  const rest = pickable.filter((model) => !usual.some((kept) => same(model, kept)));
  const listed = searching ? [...usual, ...rest] : usual.length > 0 ? usual : pickable.slice(0, STARTING_MODELS);
  return listed.map((model) => ({
    id: `model-${modelMentionId(model)}`,
    group: t("composerSuggest.group.models"),
    label: model.label,
    detail: model.from,
    keywords: [model.modelId],
    blocked: model.from ? undefined : t("composerSuggest.unusable"),
    ...mentions({ kind: "model", id: modelMentionId(model), label: model.label }),
  }));
};

const mentionRows = (searching: boolean): Row[] => [
  ...activeProjects().map(
    (project): Row => ({
      id: `project-${project.id}`,
      group: t("composerSuggest.group.projects"),
      label: project.name,
      ...mentions({ kind: "project", id: project.id, label: project.name }),
    }),
  ),
  ...modelRows(searching),
  ...connectedApps().map(
    (app): Row => ({
      id: `app-${app.slug}`,
      group: t("composerSuggest.group.apps"),
      label: app.title,
      detail: appTrouble(app),
      keywords: [app.slug],
      login: appNeedsLogin(app) ? () => void loginApp(app.id) : undefined,
      ...mentions({ kind: "app", id: app.slug, label: app.title }),
    }),
  ),
  ...skillRows(),
  ...(bootstrapData()?.machines ?? []).map(
    (machine): Row => ({
      id: `machine-${machine.id}`,
      group: t("composerSuggest.group.computers"),
      label: deviceName(machine),
      detail: machine.online ? t("composerSuggest.online") : t("composerSuggest.offline"),
      ...mentions({ kind: "machine", id: machine.id, label: deviceName(machine) }),
    }),
  ),
  ...sortTodosByRecencyDesc(activeTodos()).flatMap((todo): Row[] =>
    todo.seqNum
      ? [
          {
            id: `todo-${todo.id}`,
            group: t("composerSuggest.group.tasks"),
            label: todo.title,
            detail: `#${todo.seqNum}`,
            keywords: [String(todo.seqNum)],
            ...mentions({ kind: "todo", id: todo.id, label: todo.title }),
          },
        ]
      : [],
  ),
];

const commandRows = (state: { running: boolean; inTask: boolean; scope?: string; onStop?: () => void }, pickModel: () => void): Row[] => [
  ...[
    { name: "side-chat", detail: t("composerSuggest.cmd.btw.detail"), icon: "message", words: [t("composerSuggest.cmd.btw.word"), "btw", "side", "chat", "question"], insert: "/side-chat " },
    { name: "files", detail: t("composerSuggest.cmd.files.detail"), icon: "file", words: [t("composerSuggest.cmd.files.word")], run: () => void pickAndUploadFiles(state.scope) },
    { name: "images", detail: t("composerSuggest.cmd.images.detail"), icon: "image", words: [t("composerSuggest.cmd.images.word"), "photo"], run: () => void pickAndUploadImages(state.scope) },
    { name: "model", detail: t("composerSuggest.cmd.model.detail"), icon: "box", words: [t("composerSuggest.cmd.model.word"), "effort"], run: () => pickModel() },
    { name: "find", detail: t("composerSuggest.cmd.find.detail"), icon: "search", words: [t("composerSuggest.cmd.find.word"), "search"], run: openFind },
    { name: "open", detail: t("composerSuggest.cmd.open.detail"), icon: "folder", words: [t("composerSuggest.cmd.open.word"), "go"], run: () => searchOpen.set("all") },
    ...(isPhone ? [] : [{ name: "terminal", detail: t("composerSuggest.cmd.terminal.detail"), icon: "terminal", words: [t("composerSuggest.cmd.terminal.word"), "shell"], run: () => setRightTab("terminal") }]),
    { name: "plugins", detail: t("composerSuggest.cmd.plugins.detail"), icon: "plug", words: [t("composerSuggest.cmd.plugins.word"), "apps", "mcp"], run: () => openSettings("apps") },
    { name: "memory", detail: t("composerSuggest.cmd.memory.detail"), icon: "layers", words: [t("composerSuggest.cmd.memory.word")], run: () => setRightTab("memory") },
    { name: "usage", detail: t("composerSuggest.cmd.usage.detail"), icon: "bar-chart", words: [t("composerSuggest.cmd.usage.word"), "quota"], run: () => openSettings("usage") },
    { name: "rename", detail: t("composerSuggest.cmd.rename.detail"), icon: "compose", words: [t("composerSuggest.cmd.rename.word"), "title"], blocked: state.inTask ? undefined : t("composerSuggest.cmd.rename.blocked"), run: renameCurrentTask },
    { name: "stop", detail: t("composerSuggest.cmd.stop.detail"), icon: "close", words: [t("composerSuggest.cmd.stop.word")], blocked: state.running ? undefined : t("composerSuggest.cmd.stop.blocked"), run: () => { if (state.onStop) state.onStop(); else void stopActiveRun(); } },
  ].map(
    ({ name, words, icon, ...command }): Row => ({
      ...command,
      id: `command-${name}`,
      group: commandsGroup(),
      label: `/${name}`,
      keywords: words,
      icon: glyph(icon),
    }),
  ),
  ...skillRows(),
];

const firstChoice = (rows: Row[]) => {
  const ready = rows.findIndex((row) => !row.blocked && !row.login);
  return ready >= 0 ? ready : stepSuggestion(rows, -1, 1);
};

export interface ComposerSuggestions {
  activeKey: () => SuggestionKey | null;
  rows: () => Row[];
  highlighted: () => number;
  highlight: (at: number) => void;
  choose: (row: Row) => void;
}

export function createComposerSuggestions(
  editor: RichEditorSession,
  state: { running: () => boolean; quiet: () => boolean; pickModel: () => void; attachmentScope?: () => string; inTask?: () => boolean; onStop?: () => void },
): ComposerSuggestions {
  const active = signal<{ key: SuggestionKey; query: string } | null>(null);
  const highlighted = signal(0);
  const keyCounts = new Map<SuggestionKey, number>();
  const rows = computed(() => {
    const now = active();
    if (!now || state.quiet()) return [];
    const list =
      now.key === "mention"
        ? mentionRows(now.query.trim().length > 0)
        : commandRows({ running: state.running(), inTask: state.inTask ? state.inTask() : activeView().kind === "worker", scope: state.attachmentScope?.(), onStop: state.onStop }, state.pickModel);
    return matchSuggestions(list, now.query);
  });
  const choose = (row: Row) => {
    const key = untracked(active)?.key;
    if (!key || row.blocked) return;
    if (row.login) {
      row.login();
      return;
    }
    editor.run(
      replaceSuggestion(
        row.mention ? [{ type: "mention", attrs: { ...row.mention } }, { type: "text", text: " " }] : (row.insert ?? ""),
        key,
      ),
    );
    active.set(null);
    editor.focus();
    row.run?.();
  };
  const press = (key: string) => {
    const list = untracked(rows);
    if (key === "ArrowDown") highlighted.set(stepSuggestion(list, highlighted(), 1));
    else if (key === "ArrowUp") highlighted.set(stepSuggestion(list, highlighted(), -1));
    else {
      const row = list[untracked(highlighted)];
      if (row) choose(row);
    }
  };
  const read = () => {
    for (const key of SUGGESTION_KEYS) {
      const now = editor.suggestion(key);
      if (!now?.active) {
        keyCounts.delete(key);
        continue;
      }
      const before = editor.textBetween(now.range.from - 1, now.range.from);
      if (key === "mention" && !startsMention(before)) {
        editor.run(exitSuggestion(key));
        continue;
      }
      const query = now.query ?? "";
      const last = untracked(active);
      if (last?.key !== key && key === "mention") void loadSettingsSection("apps");
      if (last?.key !== key || last.query !== query) {
        active.set({ key, query });
        highlighted.set(firstChoice(untracked(rows)));
      }
      const shown = untracked(rows).length > 0;
      if (now.open !== shown) editor.run(setSuggestionOpen(shown, key));
      const pressed = now.keyCount > (keyCounts.get(key) ?? now.keyCount);
      keyCounts.set(key, now.keyCount);
      if (pressed && now.lastKey) press(now.lastKey);
      return;
    }
    if (untracked(active)) active.set(null);
  };
  cleanup(editor.on("transaction", read));
  return { activeKey: () => active()?.key ?? null, rows, highlighted, highlight: (at) => highlighted.set(at), choose };
}

export function ComposerSuggestionPanel(props: { suggestions: ComposerSuggestions; width: string; bottom: number; room: number }) {
  let scroll: ScrollRef | undefined;
  let offset = 0;
  const rows = () => props.suggestions.rows();
  const listHeight = () =>
    wholeRowsHeight(rows(), Math.min(MAX_LIST_PX, Math.max(OPTION_ROW.heightPx * 3, props.room - props.bottom - (isPhone ? barHeight() + 12 : TOP_CLEARANCE_PX))), LIST_METRICS);
  const reveal = (at: number) => {
    const top = rowTop(rows(), at, LIST_METRICS);
    const from = at === 0 ? 0 : top - PAD_PX;
    const to = top + OPTION_ROW.heightPx + PAD_PX;
    if (from < offset) scroll?.scrollTo({ y: from, animated: false });
    else if (to > offset + listHeight()) scroll?.scrollTo({ y: to - listHeight(), animated: false });
  };
  effect(() => {
    const at = props.suggestions.highlighted();
    if (at >= 0 && at < untracked(rows).length) untracked(() => reveal(at));
  });
  return (
    <If when={rows().length > 0}>
      <View style={{ position: "absolute", left: 0, right: 0, bottom: props.bottom, pointerEvents: "box-none" }} class={isPhone ? "px-3" : "px-4"}>
        <View class={`w-full self-center ${props.width}`}>
          <FloatingSurface preset="palette" testID="composer-suggestions" class="w-full">
            <AppScroll
              fadeEdges
              ref={(view) => {
                scroll = view;
              }}
              onScroll={(e) => {
                offset = e.offset.y;
              }}
              style={{ maxHeight: listHeight() }}
              contentClass="p-2"
            >
              <Each of={rows()} key={(row) => row.id}>
                {(row, index) => (
                  <View>
                    <If when={index() > 0 && rows()[index() - 1]?.group !== row().group}>
                      <OptionDivider />
                    </If>
                    <If when={rows()[index() - 1]?.group !== row().group}>
                      <OptionHeading label={row().group} />
                    </If>
                    <View class={row().blocked ? "opacity-40" : ""}>
                      <OptionRow
                        testID={`suggest-${row().id}`}
                        icon={row().icon()}
                        label={row().label}
                        selected={props.suggestions.highlighted() === index()}
                        onPressDown={() => props.suggestions.choose(row())}
                        onMouseMove={() => {
                          if (!row().blocked) props.suggestions.highlight(index());
                        }}
                        detail={row().group === commandsGroup() ? undefined : (row().blocked ?? row().detail)}
                        trailing={
                          row().login ? (
                            <Tag label={t("composerSuggest.login")} />
                          ) : row().group === commandsGroup() ? (
                            <OptionDetail text={row().blocked ?? row().detail ?? ""} />
                          ) : undefined
                        }
                      />
                    </View>
                  </View>
                )}
              </Each>
            </AppScroll>
          </FloatingSurface>
        </View>
      </View>
    </If>
  );
}
