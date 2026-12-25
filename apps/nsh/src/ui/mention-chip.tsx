import { effect, Text, untracked, View } from "nsh";
import { Button } from "nsh/base";
import type { Mention } from "../lib/mentions";
import { loadSettingsSection, openMachineSettings, openSettings, openSkillSettings, selectView, settingsCache } from "../store/app-store";
import { EntityHover } from "./entity-hover";
import { machineOf, MentionIcon, projectOf, skillOf, todoOf } from "./mention-icon";
import { openTask } from "./task-menu";

export function MentionChip(props: { mention: Mention; testID: string; selected?: boolean }) {
  return (
    <View
      testID={props.testID}
      style={{ borderCurve: "continuous" }}
      class={`h-[20px] flex-row items-center gap-1 rounded-[5px] pl-[3px] pr-[5px] ${props.selected ? "bg-foreground/[0.2]" : "bg-foreground/[0.08]"}`}
    >
      <MentionIcon mention={props.mention} size={16} />
      <Text class="text-[14px] leading-[20px] text-foreground" style={{ numberOfLines: 1 }}>
        {props.mention.label}
      </Text>
    </View>
  );
}

function openerOf(mention: Mention): (() => void) | null {
  if (mention.kind === "project" && projectOf(mention.id)) return () => selectView({ kind: "project", projectId: mention.id });
  if (mention.kind === "machine" && machineOf(mention.id)) return () => openMachineSettings(mention.id);
  if (mention.kind === "skill" && skillOf(mention.id)) return () => openSkillSettings(mention.id);
  if (mention.kind === "model") return () => openSettings("models");
  if (mention.kind === "app") return () => openSettings("apps");
  const todo = mention.kind === "todo" ? todoOf(mention.id) : undefined;
  return todo ? () => openTask(todo) : null;
}

export function SentMention(props: { mention: Mention }) {
  const open = () => openerOf(props.mention);
  effect(() => {
    if (props.mention.kind === "app" && !untracked(settingsCache).apps) untracked(() => void loadSettingsSection("apps"));
  });
  return (
    <EntityHover entity={props.mention}>
      <Button
        testID={`open-mention-${props.mention.id}`}
        accessibilityLabel={props.mention.label}
        disabled={!open()}
        onPress={() => open()?.()}
        class={`rounded-[5px] ${open() ? "hover:opacity-75 active:opacity-60" : ""}`}
      >
        <MentionChip testID="sent-mention" mention={props.mention} />
      </Button>
    </EntityHover>
  );
}
