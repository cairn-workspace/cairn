import { cleanup, computed, effect, type JSX, type ScrollRef, signal, Text, untracked, View } from "nsh";
import { exitSuggestion, replaceSuggestion, type RichEditorSession, setSuggestionOpen } from "nsh/base";
import { deviceName } from "../lib/format";
import { matchSuggestions, type Mention, startsMention, stepSuggestion, type Suggestion } from "../lib/mentions";
import { activeProjects, activeTodos, bootstrapData, openSettings, pickAndUploadFiles, pickAndUploadImages, searchOpen, setRightTab, stopActiveRun } from "../store/app-store";
import { MENTION_ICONS, SUGGESTION_KEYS, type SuggestionKey } from "../ui/composer-editor";
import { AppScroll } from "../ui/app-scroll";
import { FloatingSurface } from "../ui/floating-primitives";
import { Icon, MachineMark, projectIconName } from "../ui/icons";
import { OptionHeading, OptionRow } from "../ui/option-row";
import { OPTION_ROW } from "../ui/surface-tokens";
import { openFind } from "./ConversationFind";

const TOP_CLEARANCE_PX = 60;
const MAX_LIST_PX = 292;
const HEADING_PX = 28;
const PAD_PX = 8;

interface Row extends Suggestion {
  icon: () => JSX.Element;
  mention?: Mention;
  insert?: string;
  run?: () => void;
}

const glyph = (name: string) => () => <Icon name={name} size={OPTION_ROW.iconPx} tone="fg" />;

export function mentionIcon(mention: Mention): string {
  if (mention.kind !== "project") return MENTION_ICONS[mention.kind];
  return projectIconName(activeProjects().find((project) => project.id === mention.id)?.icon, mention.label);
}

const skillRows = (): Row[] =>
  (bootstrapData()?.skills ?? []).flatMap((skill) =>
    skill.id && skill.name
      ? [
          {
            id: `skill-${skill.id}`,
            group: "技能",
            label: skill.name,
            detail: skill.description?.replace(/\s+/g, " ") ?? "",
            blocked: skill.enabled === false ? "已停用" : undefined,
            icon: glyph(MENTION_ICONS.skill),
            mention: { kind: "skill" as const, id: skill.id, label: skill.name },
          },
        ]
      : [],
  );

const mentionRows = (): Row[] => [
  ...activeProjects().map(
    (project): Row => ({
      id: `project-${project.id}`,
      group: "项目",
      label: project.name,
      icon: glyph(projectIconName(project.icon, project.name)),
      mention: { kind: "project", id: project.id, label: project.name },
    }),
  ),
  ...skillRows(),
  ...(bootstrapData()?.machines ?? []).map(
    (machine): Row => ({
      id: `machine-${machine.id}`,
      group: "电脑",
      label: deviceName(machine),
      detail: machine.online ? "在线" : "离线",
      icon: () => <MachineMark machine={machine} size={OPTION_ROW.iconPx} />,
      mention: { kind: "machine", id: machine.id, label: deviceName(machine) },
    }),
  ),
  ...activeTodos().flatMap((todo): Row[] =>
    todo.seqNum
      ? [{ id: `todo-${todo.id}`, group: "任务", label: todo.title, detail: `#${todo.seqNum}`, keywords: [String(todo.seqNum)], icon: glyph("check"), insert: `#${todo.seqNum} ` }]
      : [],
  ),
];

const commandRows = (running: boolean, pickModel: () => void): Row[] => [
  ...[
    { id: "files", label: "文件", detail: "从电脑上选择文件", icon: "file", keywords: ["file"], run: () => void pickAndUploadFiles() },
    { id: "images", label: "图片", detail: "从电脑上选择图片", icon: "image", keywords: ["image", "photo"], run: () => void pickAndUploadImages() },
    { id: "model", label: "模型", detail: "更换这个对话的模型", icon: "box", keywords: ["model"], run: () => pickModel() },
    { id: "find", label: "查找", detail: "在这个对话中查找文字", icon: "search", keywords: ["find", "search"], run: openFind },
    { id: "open", label: "打开", detail: "跳到任务、项目或操作", icon: "folder", keywords: ["open", "go"], run: () => searchOpen.set(true) },
    { id: "terminal", label: "终端", detail: "在右侧打开终端", icon: "terminal", keywords: ["terminal", "shell"], run: () => setRightTab("terminal") },
    { id: "usage", label: "用量", detail: "查看各账号的额度", icon: "bar-chart", keywords: ["usage", "quota"], run: () => openSettings("usage") },
    { id: "stop", label: "停止", detail: "停止正在进行的回复", icon: "close", keywords: ["stop"], blocked: running ? undefined : "没有正在进行的回复", run: () => void stopActiveRun() },
  ].map((command): Row => ({ ...command, id: `command-${command.id}`, group: "命令", icon: glyph(command.icon) })),
  ...skillRows(),
];

export interface ComposerSuggestions {
  rows: () => Row[];
  highlighted: () => number;
  highlight: (at: number) => void;
  choose: (row: Row) => void;
}

export function createComposerSuggestions(editor: RichEditorSession, state: { running: () => boolean; quiet: () => boolean; pickModel: () => void }): ComposerSuggestions {
  const active = signal<{ key: SuggestionKey; query: string } | null>(null);
  const highlighted = signal(0);
  const keyCounts = new Map<SuggestionKey, number>();
  const rows = computed(() => {
    const now = active();
    if (!now || state.quiet()) return [];
    return matchSuggestions(now.key === "mention" ? mentionRows() : commandRows(state.running(), state.pickModel), now.query);
  });
  const choose = (row: Row) => {
    const key = untracked(active)?.key;
    if (!key || row.blocked) return;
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
      if (last?.key !== key || last.query !== query) {
        active.set({ key, query });
        highlighted.set(stepSuggestion(untracked(rows), -1, 1));
      }
      const shown = untracked(rows).length > 0;
      if (now.open !== shown) editor.run(setSuggestionOpen(shown, key));
      const pressed = now.keyCount > (keyCounts.get(key) ?? 0);
      keyCounts.set(key, now.keyCount);
      if (pressed && now.lastKey) press(now.lastKey);
      return;
    }
    if (untracked(active)) active.set(null);
  };
  cleanup(editor.on("transaction", read));
  return { rows, highlighted, highlight: (at) => highlighted.set(at), choose };
}

function rowTop(rows: readonly Row[], at: number): number {
  const headings = new Set(rows.slice(0, at + 1).map((row) => row.group)).size;
  return PAD_PX + at * OPTION_ROW.heightPx + headings * HEADING_PX;
}

export function ComposerSuggestionPanel(props: { suggestions: ComposerSuggestions; bottom: number; room: number }) {
  let scroll: ScrollRef | undefined;
  let offset = 0;
  const rows = () => props.suggestions.rows();
  const listHeight = () => Math.min(MAX_LIST_PX, Math.max(OPTION_ROW.heightPx * 3, props.room - props.bottom - TOP_CLEARANCE_PX));
  const reveal = (at: number) => {
    const top = rowTop(rows(), at);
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
      <View style={{ position: "absolute", left: 0, right: 0, bottom: props.bottom, pointerEvents: "box-none" }} class="px-4">
        <FloatingSurface preset="popover" testID="composer-suggestions" class="w-full max-w-[820px] self-center">
          <AppScroll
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
                      trailing={
                        <If when={row().blocked ?? row().detail}>
                          <Text class={`${OPTION_ROW.detail} max-w-[68%] shrink-0`} style={{ numberOfLines: 1 }}>
                            {row().blocked ?? row().detail}
                          </Text>
                        </If>
                      }
                    />
                  </View>
                </View>
              )}
            </Each>
          </AppScroll>
        </FloatingSurface>
      </View>
    </If>
  );
}
