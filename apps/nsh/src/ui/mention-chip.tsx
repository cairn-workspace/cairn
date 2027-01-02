import { effect, signal, Text, untracked, View } from "nsh";
import { Button } from "nsh/base";
import { isImageAttachmentExt } from "../../../../packages/shared/src/protocol/attachment-token";
import type { CairnTodo } from "../api/types";
import type { Mention } from "../lib/mentions";
import { openQuestionAttachment } from "../lib/open-mention-attachment";
import { type QuestionAttachment, questionAttachmentToAttachment } from "../lib/pending-question";
import { openImageContextMenu } from "./image-menu";
import { isPhone } from "../lib/phone";
import type { ThreadReportItem } from "../lib/reported-tasks";
import {
  activeRightTabObj,
  loadSettingsSection,
  openMachineSettings,
  openSettings,
  openSkillSettings,
  openTaskTab,
  rightOpen,
  selectView,
  settingsCache,
} from "../store/app-store";
import { EntityHover } from "./entity-hover";
import {
  machineOf,
  MentionIcon,
  projectOf,
  resolveAttachmentMention,
  resolveTodo,
  skillOf,
} from "./mention-icon";
import { Spinner } from "./loading";
import { HOVER_FADE } from "./surface-tokens";
import { openTask } from "./task-menu";

export function MentionChip(props: {
  mention: Mention;
  testID: string;
  selected?: boolean;
  highlighted?: boolean;
  interactive?: boolean;
  loading?: boolean;
  maxWidth?: number;
  report?: ThreadReportItem;
  todos?: readonly CairnTodo[];
  attachments?: readonly QuestionAttachment[];
}) {
  const fill = () => {
    if (props.highlighted) return "bg-selection";
    if (props.selected) return "bg-foreground/[0.2]";
    if (props.interactive) return `${HOVER_FADE} bg-foreground/[0.08] group-hover:bg-foreground/[0.12] group-active:bg-foreground/[0.14]`;
    return "bg-foreground/[0.08]";
  };
  const attachment = () => props.mention.kind === "attachment";
  const displayLabel = () => {
    if (props.mention.kind === "todo") {
      return resolveTodo(props.mention.id, props.todos)?.title || props.mention.label;
    }
    if (props.mention.kind === "project") {
      return projectOf(props.mention.id)?.name || props.mention.label;
    }
    if (props.mention.kind === "machine") {
      return machineOf(props.mention.id)?.name || props.mention.label;
    }
    if (props.mention.kind === "skill") {
      return skillOf(props.mention.id)?.name || props.mention.label;
    }
    return props.mention.label;
  };
  const heightClass = () => (attachment() && isPhone ? "min-h-[34px] py-1" : "h-[20px]");
  return (
    <View
      testID={props.testID}
      style={{ borderCurve: "continuous", maxWidth: props.maxWidth, cursor: "default" }}
      class={`${heightClass()} flex-row items-center gap-1 rounded-[5px] pl-[3px] pr-[5px] ${fill()}`}
    >
      <If when={props.loading === true} else={<MentionIcon mention={props.mention} size={16} report={props.report} todos={props.todos} attachments={props.attachments} />}>
        <Spinner size={12} />
      </If>
      <Text
        class="shrink text-[14px] leading-[20px] text-foreground"
        style={{
          numberOfLines: 1,
          cursor: "default",
          ...(attachment() ? { textOverflow: "ellipsis-middle" as const } : {}),
        }}
      >
        {displayLabel()}
      </Text>
    </View>
  );
}

function openerOf(
  mention: Mention,
  report?: ThreadReportItem,
  todos?: readonly CairnTodo[],
  attachments?: readonly QuestionAttachment[],
): (() => void | Promise<unknown>) | null {
  if (mention.kind === "attachment") {
    const att = resolveAttachmentMention(mention, attachments);
    if (!att) return null;
    return () => openQuestionAttachment(att, attachments);
  }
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

export function SentMention(props: {
  mention: Mention;
  highlighted?: boolean;
  report?: ThreadReportItem;
  todos?: readonly CairnTodo[];
  attachments?: readonly QuestionAttachment[];
  testID?: string;
  maxWidth?: number;
}) {
  const opening = signal(false);
  const open = () => openerOf(props.mention, props.report, props.todos, props.attachments);
  const activePreview = () => {
    if (props.mention.kind !== "attachment" || !rightOpen()) return false;
    const resolved = resolveAttachmentMention(props.mention, props.attachments);
    const activeAttId = activeRightTabObj()?.outputItem?.artifact?.attachmentId;
    return Boolean(activeAttId && (activeAttId === props.mention.id || (resolved && activeAttId === resolved.attachmentId)));
  };
  effect(() => {
    if (props.mention.kind === "app" && !untracked(settingsCache).apps) untracked(() => void loadSettingsSection("apps"));
  });
  const handlePress = () => {
    const action = open();
    if (!action || opening()) return;
    if (props.mention.kind !== "attachment") {
      void action();
      return;
    }
    opening.set(true);
    void Promise.resolve(action()).finally(() => opening.set(false));
  };
  const imageAttachment = () => {
    if (props.mention.kind !== "attachment") return null;
    const resolved = resolveAttachmentMention(props.mention, props.attachments);
    if (!resolved || !isImageAttachmentExt(resolved.ext)) return null;
    const converted = questionAttachmentToAttachment(resolved);
    return converted.kind === "image" ? converted : null;
  };
  const button = () => (
    <Button
      testID={props.testID ?? `open-mention-${props.mention.id}`}
      accessibilityLabel={props.mention.label}
      disabled={!open() || opening()}
      selected={activePreview()}
      onPress={handlePress}
      onContextMenu={(e) => {
        const img = imageAttachment();
        if (img) openImageContextMenu(img, e);
      }}
      style={{ cursor: "default" }}
      class={`group rounded-[5px] ${props.mention.kind === "attachment" && isPhone ? "min-h-[34px] justify-center" : ""}`}
    >
      <MentionChip
        testID="sent-mention"
        maxWidth={props.maxWidth}
        mention={props.mention}
        selected={activePreview()}
        highlighted={props.highlighted}
        interactive={Boolean(open())}
        loading={opening()}
        report={props.report}
        todos={props.todos}
        attachments={props.attachments}
      />
    </Button>
  );
  return (
    <If when={props.mention.kind === "attachment" && isPhone} else={<EntityHover entity={props.mention} report={props.report} todos={props.todos} attachments={props.attachments}>{button()}</EntityHover>}>
      {button()}
    </If>
  );
}
