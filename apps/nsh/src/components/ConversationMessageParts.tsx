import { type JSX, Text, View } from "nsh";
import { Button, TextView } from "nsh/base";
import { renderAttachmentTokensToLabels } from "../../../../packages/shared/src/attachment-token";
import type { CairnArtifact, CairnMessage } from "../api/types";
import {
  extractRunnerOfflineNotice,
  formatRelativeAge,
  turnFailureOf,
  turnFailureText,
} from "../lib/format";
import { type ReplyPart, splitReply } from "../lib/message-attachments";
import type { PlacedWork, TraceItem } from "../lib/work-trace";
import {
  type ModelSwitchMark,
  openArtifact,
  quotedSnippet,
  retryingTurn,
  retryLastTurn,
  selectView,
} from "../store/app-store";
import { CopyButton } from "../ui/copy-button";
import { Icon, ModelMark } from "../ui/icons";
import { MacButton, StatusDot } from "../ui/primitives";
import { FILL, NOTICE_CARD_STYLE } from "../ui/surface-tokens";
import { AttachmentImage, ReplyFile, UserBubble } from "./MessageAttachments";
import { traceText, WorkTraceDisclosure } from "./WorkTrace";

const TEXTVIEW_MENU = [
  { id: "copy", label: "复制" },
  { id: "quote", label: "引用追问" },
] as const;

function hasComplexMarkdown(text: string): boolean {
  return (
    text.includes("```") ||
    text.includes("\n|") ||
    /^#{1,6}\s/m.test(text) ||
    /^\s*[-*+]\s/m.test(text) ||
    /^\s*\d+\.\s/m.test(text) ||
    /\[[^\]]+\]\([^)]+\)/.test(text) ||
    text.includes("**") ||
    text.includes("`")
  );
}

function ReplyText(props: { text: string; msgId: string }) {
  return (
    <View>
      <If when={hasComplexMarkdown(props.text)}>
        <TextView
          markdown={props.text}
          links="open"
          selectable
          contextMenu={[...TEXTVIEW_MENU]}
          onContextMenuSelect={(e) => {
            if (e.id === "quote") quotedSnippet.set({ msgId: props.msgId, text: props.text.slice(0, 200) });
          }}
          class="text-[15px] text-foreground leading-[24px]"
        />
      </If>
      <If when={!hasComplexMarkdown(props.text)}>
        <Text class="text-[15px] text-foreground leading-[24px]">{props.text}</Text>
      </If>
    </View>
  );
}

function ReplyPartView(props: { part: ReplyPart; msgId: string }) {
  const text = () => (props.part.kind === "text" ? props.part.text : null);
  const image = () => (props.part.kind === "image" ? props.part : null);
  const file = () => (props.part.kind === "file" ? props.part : null);
  return (
    <View>
      <If when={text()}>{(value) => <ReplyText text={value()} msgId={props.msgId} />}</If>
      <If when={image()}>{(value) => <AttachmentImage image={value()} />}</If>
      <If when={file()}>{(value) => <ReplyFile part={value()} />}</If>
    </View>
  );
}

export function CoordinatorWork(props: { work: PlacedWork }) {
  return (
    <WorkTraceDisclosure
      testID="coordinator-work"
      steps={props.work.steps}
      state={props.work.state}
      durationMs={props.work.durationMs}
    />
  );
}

export function AssistantReply(props: { text: string; msgId: string; startsTasks?: boolean }) {
  return (
    <View testID="assistant-bubble" class="group max-w-full pr-6 gap-3">
      <Each of={splitReply(props.text)} key={(part) => part.key}>
        {(part) => <ReplyPartView part={part()} msgId={props.msgId} />}
      </Each>
      <If when={!props.startsTasks}>
        <CopyButton
          testID="copy-reply"
          text={() => renderAttachmentTokensToLabels(props.text)}
          label={traceText().copyReply}
          copiedLabel={traceText().copied}
          revealOnHover
          class="-ml-1 -mt-1.5"
        />
      </If>
    </View>
  );
}

export function OarRecordRow(props: { item: TraceItem }) {
  const it = () => props.item;

  return (
    <View class={it().kind === "user" ? "items-end" : "items-start gap-2 w-full"}>
      <If when={it().kind === "user"}>
        <UserBubble text={it().text} at={it().at} />
      </If>

      <If when={it().kind === "work"}>
        <WorkTraceDisclosure
          testID="oar-work-group"
          steps={it().steps ?? []}
          durationMs={it().durationMs}
          state={it().state}
        />
      </If>

      <If when={it().kind === "assistant"}>
        <AssistantReply text={it().text} msgId={it().key} />
      </If>

      <If when={it().kind === "error"}>
        <View
          style={NOTICE_CARD_STYLE}
          class="w-full max-w-[680px] flex-row items-center gap-2.5 border-[0.5px] border-hairline bg-card px-3.5 py-2.5"
        >
          <StatusDot tone="error" size={7} />
          <Text class="flex-1 text-[13px] text-foreground">{it().text}</Text>
        </View>
      </If>

      <If when={it().kind === "question" || it().kind === "approval"}>
        <View
          style={NOTICE_CARD_STYLE}
          class="w-full max-w-[680px] border-[0.5px] border-hairline bg-card px-3.5 py-2.5 gap-1"
        >
          <View class="flex-row items-center gap-2">
            <StatusDot tone="waiting" size={6} />
            <Text class="text-[13px] font-semibold text-foreground">
              {it().title || (it().kind === "approval" ? traceText().approval : traceText().question)}
            </Text>
          </View>
          <Text class="text-[13px] text-muted-foreground">{it().text}</Text>
        </View>
      </If>
    </View>
  );
}

export function OutputsSummaryCard(props: { items: CairnArtifact[] }) {
  return (
    <If when={props.items.length > 0}>
      <View class="w-full max-w-[540px] rounded-2xl border border-hairline bg-card/60 p-3 gap-2">
        <Text class="text-[13px] font-semibold text-muted-foreground px-1">网页成果</Text>
        <Each of={props.items.slice(0, 4)} key={(a) => a.id}>
          {(art) => (
            <Button
              testID={`output-card-${art().id}`}
              onPress={() => void openArtifact(art())}
              class="flex-row items-center gap-3 rounded-xl px-1.5 py-1.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
            >
              <View class="h-10 w-10 rounded-xl bg-muted/80 items-center justify-center shrink-0">
                <Icon name="code" size={16} tone="muted" />
              </View>
              <View class="flex-1 min-w-0">
                <Text class="text-[14px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
                  {art().fileName}
                </Text>
                <Text class="text-[12.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  版本 {art().seq}
                </Text>
              </View>
            </Button>
          )}
        </Each>
      </View>
    </If>
  );
}

const SWITCH_RULE_LEFT = "linear-gradient(to right, transparent, black)";
const SWITCH_RULE_RIGHT = "linear-gradient(to left, transparent, black)";

export function EventDivider(props: { testID: string; children?: JSX.Element }) {
  return (
    <View testID={props.testID} class="w-full flex-row items-center justify-center gap-3 py-1">
      <View class="h-px min-w-6 max-w-[150px] flex-1 bg-foreground/20" style={{ maskImage: SWITCH_RULE_LEFT }} />
      <View class="shrink flex-row items-center gap-1.5">{props.children}</View>
      <View class="h-px min-w-6 max-w-[150px] flex-1 bg-foreground/20" style={{ maskImage: SWITCH_RULE_RIGHT }} />
    </View>
  );
}

export function ModelSwitchDivider(props: { mark: ModelSwitchMark }) {
  return (
    <EventDivider testID={`model-switch-${props.mark.id}`}>
      <ModelMark provider={props.mark.provider} modelId={props.mark.modelId} size={16} />
      <Text class="text-[14px] text-muted-foreground">已切换到 {props.mark.label}</Text>
    </EventDivider>
  );
}

export function DividerAction(props: { testID: string; label: string; disabled?: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      disabled={props.disabled}
      onPress={props.onPress}
      style={{ borderCurve: "continuous" }}
      class={`h-7 items-center justify-center rounded-[8px] px-2 ${FILL.idle} active:bg-foreground/[0.14]`}
    >
      <Text class={`text-[14px] ${props.disabled ? "text-muted-foreground" : "text-foreground"}`}>{props.label}</Text>
    </Button>
  );
}

export function TurnFailureRow(props: { message: CairnMessage; latest: boolean; onSwapModel: () => void }) {
  const view = () => {
    const facts = turnFailureOf(props.message.content);
    return facts ? turnFailureText(facts) : null;
  };
  return (
    <If when={view()}>
      {(v) => (
        <View class="w-full gap-1">
          <EventDivider testID="turn-failure">
            <Text class="shrink text-[14px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {v().title}
            </Text>
            <If when={props.latest}>
              <If when={v().swap}>
                <DividerAction testID="turn-failure-swap" label="换模型" onPress={props.onSwapModel} />
              </If>
              <DividerAction
                testID="turn-failure-retry"
                label={retryingTurn() ? "重试中…" : "重试"}
                disabled={retryingTurn()}
                onPress={() => void retryLastTurn()}
              />
            </If>
          </EventDivider>
          <If when={v().why}>
            <Text class="self-center max-w-[560px] text-center text-[12px] leading-[18px] text-muted-foreground">
              {v().why}
            </Text>
          </If>
        </View>
      )}
    </If>
  );
}

export function RunnerOfflineNoticeCard(props: { notice: NonNullable<ReturnType<typeof extractRunnerOfflineNotice>> }) {
  const n = () => props.notice;
  return (
    <View
      testID="chief-runner-offline"
      style={NOTICE_CARD_STYLE}
      class="w-full max-w-[640px] border-[0.5px] border-hairline bg-card px-4 py-3 gap-2"
    >
      <View class="gap-1">
        <View class="flex-row items-center gap-2">
          <StatusDot tone={n().backAt !== null ? "running" : "waiting"} size={7} />
          <Text class="text-[13.5px] font-semibold text-foreground">
            {n().backAt !== null ? `${n().machineName} 已恢复在线` : `${n().machineName} 已离线`}
          </Text>
        </View>
        <Text class="text-[12.5px] text-muted-foreground">
          {n().backAt !== null
            ? "已触发待恢复任务的续连检查。"
            : n().lastSeenAt > 0
              ? `最后在线 ${formatRelativeAge(n().lastSeenAt)} · ${n().todos.filter((t) => t.state === "waiting").length} 个任务等待恢复`
              : "尚未连接到服务端"}
        </Text>
      </View>
      <If when={n().todos.length > 0}>
        <View class="flex-row flex-wrap gap-1.5">
          <Each of={n().todos} key={(t) => t.id}>
            {(t) => (
              <MacButton
                testID={`runner-offline-todo-${t().id}`}
                label={`${t().title}${t().state === "moved" ? "（已改派）" : ""}`}
                onPress={() => selectView({ kind: "worker", todoId: t().id, projectId: null })}
              />
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}
