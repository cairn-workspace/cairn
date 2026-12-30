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
  questionAttachmentsUncitedAcrossCard,
  questionCardOf,
  questionTextWithInlineAttachments,
} from "../../lib/pending-question";
import { withLatinSpaces } from "../../lib/task-standing";
import { type PlacedWork, type TraceItem, visibleReply } from "../../lib/work-trace";
import { plainFindText } from "./ConversationFind";
import type { ConversationSurfaceMode } from "./ConversationSurface";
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
      if (item.kind === "user") {
        return [
          userFindBlock(item.key, item.text),
          ...(item.briefing ? [userFindBlock(`${item.key}:briefing`, item.briefing)] : []),
        ];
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
    if (compaction) return replyFindBlocks(m.id, compactionHeadline());
    const asked = questionCardOf(m.content);
    if (asked) {
      const uncited = questionAttachmentsUncitedAcrossCard(asked);
      return asked.questions.map((q, idx) => ({
        key: `question-${asked.requestId}-${idx}`,
        text: plainFindText(
          withLatinSpaces(questionTextWithInlineAttachments(q.question, idx === 0 ? uncited : [])),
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
      if (item.kind === "user") {
        const body = mentionsAsText(item.text);
        return [{ from: "owner", text: item.briefing ? `${body}\n\n${item.briefing}`.trim() : body }];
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
    if (compaction) return [{ from: "agent", text: compactionHeadline() }];
    return isCardMessage(m.content)
      ? []
      : [{ from: "agent", text: readableReply(extractMessageText(visibleReply(m.content))) }];
  });
}
