import type { CairnMessage } from "../../api/types";
import { isCardMessage } from "../../lib/code-card";
import { mentionsAsText } from "../../lib/mentions";
import { readableReply } from "../../lib/reply-ui/readable";
import type { ThreadLine } from "../../lib/thread-steps";
import type { FindBlock } from "../../lib/conversation-find";
import {
  accountSwitchedHeadline,
  compactionHeadline,
  extractAccountSwitchedNotice,
  extractCompactionNotice,
  extractMessageText,
  extractQuotaExhaustedNotice,
  quotaExhaustedHeadline,
} from "../../lib/format";
import {
  questionAttachmentsForPrompt,
  questionCardOf,
  questionTextWithInlineAttachments,
} from "../../lib/pending-question";
import { withLatinSpaces } from "../../lib/task-standing";
import { isAttachmentOnlyParts, splitReply } from "../../lib/message-attachments";
import { shouldShowTimeDivider } from "../../lib/message-grouping";
import { type PlacedWork, type TraceItem, visibleReply } from "../../lib/work-trace";
import { plainFindText } from "./ConversationFind";
export type ConversationSurfaceMode = "chief" | "worker";
import { replyFindBlocks, userFindBlock } from "./ConversationMessageParts";

export function placedWorkEqual(a: PlacedWork, b: PlacedWork): boolean {
  return (
    a.key === b.key &&
    a.state === b.state &&
    a.durationMs === b.durationMs &&
    a.steps.length === b.steps.length &&
    a.steps.every((step, i) => {
      const other = b.steps[i];
      return (
        step.key === other.key &&
        step.kind === other.kind &&
        step.cardMessageId === other.cardMessageId &&
        step.status === other.status &&
        step.underway === other.underway &&
        step.durationMs === other.durationMs &&
        step.detail.length === other.detail.length
      );
    })
  );
}

export function placedWorkMapEqual(a: Map<string, PlacedWork>, b: Map<string, PlacedWork>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, workA] of a) {
    const workB = b.get(id);
    if (!workB || !placedWorkEqual(workA, workB)) return false;
  }
  return true;
}

export function buildAppsAfterByMessage(
  messages: readonly Pick<CairnMessage, "id">[],
  reported: {
    forReply: Map<string, readonly { todoId: string }[]>;
    standaloneBefore: Map<string, readonly { todoId: string }[]>;
  },
): Map<string, string[]> {
  const last = new Map<string, string>();
  for (const m of messages) {
    for (const report of [
      ...(reported.forReply.get(m.id) ?? []),
      ...(reported.standaloneBefore.get(m.id) ?? []),
    ]) {
      last.set(report.todoId, m.id);
    }
  }
  const byMessage = new Map<string, string[]>();
  for (const [todoId, messageId] of last) {
    const list = byMessage.get(messageId);
    if (list) list.push(todoId);
    else byMessage.set(messageId, [todoId]);
  }
  return byMessage;
}

export function buildConversationFindBlocks(input: {
  mode: ConversationSurfaceMode;
  groupedOar: readonly TraceItem[];
  visibleMessages: readonly CairnMessage[];
}): FindBlock[] {
  if (input.mode === "worker") {
    return input.groupedOar.flatMap((item) => {
      if (item.systemKind) return [];
      if (item.kind === "user") {
        return [
          userFindBlock(item.key, item.text),
          ...(item.briefing ? [userFindBlock(`${item.key}:briefing`, item.briefing)] : []),
        ];
      }
      if (item.kind === "account_switch" && item.accountSwitch) {
        return replyFindBlocks(
          item.key,
          accountSwitchedHeadline({
            kind: "account_switched",
            machineId: "",
            machineName: item.accountSwitch.machineName ?? "",
            vendor: item.accountSwitch.vendor,
            fromLabel: item.accountSwitch.fromLabel ?? item.accountSwitch.fromAccountId,
            toLabel: item.accountSwitch.toLabel ?? item.accountSwitch.toAccountId ?? "",
            automatic: item.accountSwitch.automatic,
            moved: 0,
          }),
        );
      }
      if (item.kind === "compaction") {
        return replyFindBlocks(item.key, compactionHeadline(item.compaction));
      }
      return item.kind === "assistant" ? replyFindBlocks(item.key, item.text) : [];
    });
  }
  return input.visibleMessages.flatMap((m) => {
    if (m.role === "user") return [userFindBlock(m.id, extractMessageText(m.content))];
    const switched = extractAccountSwitchedNotice(m.content);
    if (switched) return replyFindBlocks(m.id, accountSwitchedHeadline(switched));
    const exhausted = extractQuotaExhaustedNotice(m.content);
    if (exhausted) return replyFindBlocks(m.id, quotaExhaustedHeadline(exhausted));
    const compaction = extractCompactionNotice(m.content);
    if (compaction) return replyFindBlocks(m.id, compactionHeadline(compaction));
    const asked = questionCardOf(m.content);
    if (asked) {
      return asked.questions.map((q, idx) => ({
        key: `question-${asked.requestId}-${idx}`,
        text: plainFindText(
          withLatinSpaces(questionTextWithInlineAttachments(q.question, questionAttachmentsForPrompt(asked, idx))),
        ),
      }));
    }
    return isCardMessage(m.content) ? [] : replyFindBlocks(m.id, extractMessageText(visibleReply(m.content)));
  });
}

export function buildConversationReadLines(input: {
  mode: ConversationSurfaceMode;
  groupedOar: readonly TraceItem[];
  visibleMessages: readonly CairnMessage[];
}): ThreadLine[] {
  if (input.mode === "worker") {
    return input.groupedOar.flatMap((item): ThreadLine[] => {
      if (item.systemKind) return [];
      if (item.kind === "user") {
        const body = mentionsAsText(item.text);
        return [{ from: "owner", text: item.briefing ? `${body}\n\n${item.briefing}`.trim() : body }];
      }
      if (item.kind === "account_switch" && item.accountSwitch) {
        return [
          {
            from: "agent",
            text: accountSwitchedHeadline({
              kind: "account_switched",
              machineId: "",
              machineName: item.accountSwitch.machineName ?? "",
              vendor: item.accountSwitch.vendor,
              fromLabel: item.accountSwitch.fromLabel ?? item.accountSwitch.fromAccountId,
              toLabel: item.accountSwitch.toLabel ?? item.accountSwitch.toAccountId ?? "",
              automatic: item.accountSwitch.automatic,
              moved: 0,
            }),
          },
        ];
      }
      if (item.kind === "compaction") {
        return [{ from: "agent", text: compactionHeadline(item.compaction) }];
      }
      return item.kind === "assistant" ? [{ from: "agent", text: readableReply(item.text) }] : [];
    });
  }
  return input.visibleMessages.flatMap((m): ThreadLine[] => {
    if (m.role === "user") return [{ from: "owner", text: mentionsAsText(extractMessageText(m.content)) }];
    const switched = extractAccountSwitchedNotice(m.content);
    if (switched) return [{ from: "agent", text: accountSwitchedHeadline(switched) }];
    const exhausted = extractQuotaExhaustedNotice(m.content);
    if (exhausted) return [{ from: "agent", text: quotaExhaustedHeadline(exhausted) }];
    const compaction = extractCompactionNotice(m.content);
    if (compaction) return [{ from: "agent", text: compactionHeadline(compaction) }];
    return isCardMessage(m.content)
      ? []
      : [{ from: "agent", text: readableReply(extractMessageText(visibleReply(m.content))) }];
  });
}

export function groupModelSwitchMarksByAnchor<T extends { viewKey: string; afterMessageId: string | null }>(
  marks: readonly T[],
  viewKey: string,
  allMessages: readonly CairnMessage[],
  isNoise: (message: CairnMessage) => boolean,
): Map<string | null, T[]> {
  const lastNonNoiseBefore = new Map<string, string | null>();
  const visibleIds = new Set<string>();
  let prevVisible: string | null = null;
  for (let i = 0; i < allMessages.length; i++) {
    const msg = allMessages[i];
    lastNonNoiseBefore.set(msg.id, prevVisible);
    if (!isNoise(msg)) {
      visibleIds.add(msg.id);
      prevVisible = msg.id;
    }
  }
  const grouped = new Map<string | null, T[]>();
  for (const mark of marks) {
    if (mark.viewKey !== viewKey) continue;
    const anchor =
      mark.afterMessageId === null
        ? null
        : lastNonNoiseBefore.has(mark.afterMessageId)
          ? visibleIds.has(mark.afterMessageId)
            ? mark.afterMessageId
            : (lastNonNoiseBefore.get(mark.afterMessageId) ?? null)
          : null;
    const list = grouped.get(anchor);
    if (list) list.push(mark);
    else grouped.set(anchor, [mark]);
  }
  return grouped;
}

export interface CoalescedChiefMessage {
  key: string;
  anchorFirst: CairnMessage;
  anchorLast: CairnMessage;
  anchorLastId: string;
  memberIds: string[];
  text: string;
  pureAttachments: boolean;
}

export function coalesceChiefAttachmentMessages(
  messages: readonly CairnMessage[],
  options: {
    hasWorkTrace: (msg: CairnMessage) => boolean;
    isCardOrNotice: (msg: CairnMessage) => boolean;
    hasBoundaryBefore: (msgId: string) => boolean;
    hasBoundaryAfter: (msgId: string) => boolean;
  },
): CoalescedChiefMessage[] {
  const out: CoalescedChiefMessage[] = [];
  const isMergeable = (msg: CairnMessage): { ok: boolean; text: string } => {
    if (msg.role !== "assistant") return { ok: false, text: "" };
    if (msg.tokenUsage) return { ok: false, text: "" };
    if (options.hasWorkTrace(msg) || options.isCardOrNotice(msg)) return { ok: false, text: "" };
    const text = extractMessageText(visibleReply(msg.content));
    const parts = splitReply(text);
    return { ok: isAttachmentOnlyParts(parts), text };
  };
  for (const msg of messages) {
    const info = isMergeable(msg);
    const prev = out.at(-1);
    if (
      info.ok &&
      prev &&
      prev.pureAttachments &&
      !options.hasBoundaryAfter(prev.anchorLastId) &&
      !options.hasBoundaryBefore(msg.id) &&
      !shouldShowTimeDivider(prev.anchorLast.createdAt, msg.createdAt)
    ) {
      prev.anchorLast = msg;
      prev.anchorLastId = msg.id;
      prev.memberIds.push(msg.id);
      prev.text = `${prev.text}\n${info.text}`;
      continue;
    }
    const text = info.ok ? info.text : extractMessageText(msg.role === "user" ? msg.content : visibleReply(msg.content));
    out.push({
      key: msg.id,
      anchorFirst: msg,
      anchorLast: msg,
      anchorLastId: msg.id,
      memberIds: [msg.id],
      text,
      pureAttachments: info.ok,
    });
  }
  return out;
}

export function resolveComposerPlaceholderKey(input: {
  talkActive: boolean;
  talkPhase: string;
  talkCanCutIn: boolean;
  voiceActive: boolean;
  isWorker: boolean;
  narrow: boolean;
}):
  | "voiceControls.talkCutInPlaceholder"
  | "voiceControls.talkButtonBreakInPlaceholder"
  | "convPane.placeholderListening"
  | "convPane.placeholderWorkerCompact"
  | "convPane.placeholderWorker"
  | "convPane.placeholderCompact"
  | "convPane.placeholderDefault"
  | null {
  if (input.talkActive) {
    if (input.talkPhase === "speaking") {
      return input.talkCanCutIn ? "voiceControls.talkCutInPlaceholder" : "voiceControls.talkButtonBreakInPlaceholder";
    }
    return input.talkPhase === "listening" && input.voiceActive ? "convPane.placeholderListening" : null;
  }
  if (input.voiceActive) return "convPane.placeholderListening";
  if (input.isWorker) return input.narrow ? "convPane.placeholderWorkerCompact" : "convPane.placeholderWorker";
  return input.narrow ? "convPane.placeholderCompact" : "convPane.placeholderDefault";
}
