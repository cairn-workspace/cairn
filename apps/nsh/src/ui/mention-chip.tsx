import { effect, Text, untracked, View } from "nsh";
import { Button } from "nsh/base";
import type { CairnTodo } from "../api/types";
import type { Mention } from "../lib/mentions";
import type { ThreadReportItem } from "../lib/reported-tasks";
import { loadSettingsSection, openMachineSettings, openSettings, openSkillSettings, openTaskTab, selectView, settingsCache } from "../store/app-store";
import { EntityHover } from "./entity-hover";
import { machineOf, MentionIcon, projectOf, resolveTodo, skillOf } from "./mention-icon";
import { openTask } from "./task-menu";

export function MentionChip(props: { mention: Mention; testID: string; selected?: boolean; report?: ThreadReportItem; todos?: readonly CairnTodo[] }) {
  return (
    <View
      testID={props.testID}
      style={{ borderCurve: "continuous" }}
      class={`h-[20px] max-w-full min-w-0 shrink overflow-hidden flex-row items-center gap-1 rounded-[5px] pl-[3px] pr-[5px] ${props.selected ? "bg-foreground/[0.2]" : "bg-foreground/[0.08]"}`}
    >
      <View class="shrink-0"><MentionIcon mention={props.mention} size={16} report={props.report} todos={props.todos} /></View>
      <Text class="min-w-0 shrink text-[14px] leading-[20px] text-foreground" style={{ numberOfLines: 1 }}>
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

export function SentMention(props: { mention: Mention; report?: ThreadReportItem; todos?: readonly CairnTodo[]; testID?: string }) {
  const open = () => openerOf(props.mention, props.report, props.todos);
  effect(() => {
    if (props.mention.kind === "app" && !untracked(settingsCache).apps) untracked(() => void loadSettingsSection("apps"));
  });
  return (
    <EntityHover entity={props.mention} report={props.report} todos={props.todos} class="max-w-full min-w-0 shrink">
      <Button
        testID={props.testID ?? `open-mention-${props.mention.id}`}
        accessibilityLabel={props.mention.label}
        disabled={!open()}
        onPress={() => open()?.()}
        class={`max-w-full min-w-0 shrink rounded-[5px] ${open() ? "hover:opacity-75 active:opacity-60" : ""}`}
      >
        <MentionChip testID="sent-mention" mention={props.mention} report={props.report} todos={props.todos} />
      </Button>
    </EntityHover>
  );
}
