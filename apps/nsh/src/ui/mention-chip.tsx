import { effect, Text, untracked, View } from "nsh";
import { Button } from "nsh/base";
import type { CairnTodo } from "../api/types";
import type { Mention } from "../lib/mentions";
import type { ThreadReportItem } from "../lib/reported-tasks";
import { loadSettingsSection, openMachineSettings, openSettings, openSkillSettings, openTaskTab, selectView, settingsCache } from "../store/app-store";
import { EntityHover } from "./entity-hover";
import { machineOf, MentionIcon, projectOf, resolveTodo, skillOf } from "./mention-icon";
import { HOVER_FADE } from "./surface-tokens";
import { openTask } from "./task-menu";

export function MentionChip(props: { mention: Mention; testID: string; selected?: boolean; interactive?: boolean; maxWidth?: number; report?: ThreadReportItem; todos?: readonly CairnTodo[] }) {
  const fill = () => {
    if (props.selected) return "bg-foreground/[0.2]";
    if (props.interactive) return `${HOVER_FADE} bg-foreground/[0.08] group-hover:bg-foreground/[0.12] group-active:bg-foreground/[0.14]`;
    return "bg-foreground/[0.08]";
  };
  return (
    <View
      testID={props.testID}
      style={{ borderCurve: "continuous", maxWidth: props.maxWidth, cursor: "default" }}
      class={`h-[20px] flex-row items-center gap-1 rounded-[5px] pl-[3px] pr-[5px] ${fill()}`}
    >
      <MentionIcon mention={props.mention} size={16} report={props.report} todos={props.todos} />
      <Text class="shrink text-[14px] leading-[20px] text-foreground" style={{ numberOfLines: 1, cursor: "default" }}>
        {props.mention.label}
      </Text>
    </View>
  );
}

function openerOf(mention: Mention, report?: ThreadReportItem, todos?: readonly CairnTodo[]): (() => void) | null {
  if (mention.kind === "project" && projectOf(mention.id)) return () => selectView({ kind: "project", projectId: mention.id });
  if (mention.kind === "machine" && machineOf(mention.id)) return () => openMachineSettings(mention.id);
  if (mention.kind === "skill" && skillOf(mention.id)) return () => openSkillSettings(mention.id);
  if (mention.kind === "model") return () => openSettings("models");
  if (mention.kind === "app") return () => openSettings("apps");
  if (mention.kind === "todo") {
    const todo = resolveTodo(mention.id, todos);
    if (todo) return () => openTask(todo);
    if (report) {
      return () => {
        selectView({ kind: "worker", todoId: report.todoId });
        openTaskTab({ id: report.todoId, title: report.title, projectId: null });
      };
    }
  }
  return null;
}

export function SentMention(props: { mention: Mention; report?: ThreadReportItem; todos?: readonly CairnTodo[]; testID?: string; maxWidth?: number }) {
  const open = () => openerOf(props.mention, props.report, props.todos);
  effect(() => {
    if (props.mention.kind === "app" && !untracked(settingsCache).apps) untracked(() => void loadSettingsSection("apps"));
  });
  return (
    <EntityHover entity={props.mention} report={props.report} todos={props.todos}>
      <Button
        testID={props.testID ?? `open-mention-${props.mention.id}`}
        accessibilityLabel={props.mention.label}
        disabled={!open()}
        onPress={() => open()?.()}
        style={{ cursor: "default" }}
        class="group rounded-[5px]"
      >
        <MentionChip testID="sent-mention" maxWidth={props.maxWidth} mention={props.mention} interactive={Boolean(open())} report={props.report} todos={props.todos} />
      </Button>
    </EntityHover>
  );
}
