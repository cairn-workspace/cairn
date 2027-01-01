import { effect, signal, Text, untracked, View } from "nsh";
import { Button, Collapsible } from "nsh/base";
import type { QuestionAnswerRecordPayload } from "../../../../../packages/shared/src/protocol/question-answer-record";
import { t } from "../../i18n";
import { splitMessageAttachments } from "../../lib/message-attachments";
import type { ParsedWorkerQuestionAnswer, QuestionAttachment } from "../../lib/pending-question";
import {
  buildReceiptCollapsedSummary,
  collectReceiptAnswerAttachments,
} from "../../lib/question-composer-mode";
import { questionWords, withLatinSpaces } from "../../lib/task-standing";
import { Appear } from "../../ui/appear";
import { FoldChevron } from "../../ui/fold-chevron";
import { Icon } from "../../ui/icons";
import { INTERACTION_CURSOR, TEXT_SELECTION_CLASS } from "../../ui/surface-tokens";
import { FindableText, type TrailingQuestionAttachments } from "./ConversationFind";
import { AttachmentRun } from "./MessageAttachments";

function ReceiptAnswerContent(props: {
  text: string;
  choices?: readonly string[];
  attachments?: readonly string[];
  answered: boolean;
}) {
  const rawBody = () => {
    const joined = [props.text, ...(props.attachments ?? [])].filter(Boolean).join("\n\n");
    return splitMessageAttachments(joined);
  };
  const bodyText = () => rawBody().text.trim();
  const media = () => rawBody().attachments;
  return (
    <View class="gap-1.5">
      <If when={(props.choices?.length ?? 0) > 0}>
        <View class="flex-row flex-wrap items-center gap-1.5">
          <Each of={props.choices ?? []} key={(c) => c}>
            {(choice) => (
              <View
                style={{ borderCurve: "continuous" }}
                class="rounded-full bg-foreground/[0.08] px-2.5 py-0.5"
              >
                <Text class="text-[12px] font-medium text-foreground" style={{ userSelect: "text" }}>
                  {withLatinSpaces(choice())}
                </Text>
              </View>
            )}
          </Each>
        </View>
      </If>
      <If when={bodyText().length > 0}>
        <Text
          class={`text-[13px] leading-[20px] ${props.answered ? "text-foreground/90" : "text-muted-foreground"} ${TEXT_SELECTION_CLASS}`}
          style={{ userSelect: "text" }}
        >
          {withLatinSpaces(bodyText())}
        </Text>
      </If>
      <AttachmentRun items={media()} among={media()} align="start" maxWidth={280} allowPageCard={false} />
    </View>
  );
}

export function QuestionReceiptCard(props: {
  testID?: string;
  toggleTestID?: string;
  originLabel: string;
  onOpenOrigin?: () => void;
  statusLabel: string;
  answered: boolean;
  pending?: boolean;
  defaultExpanded?: boolean;
  questionLabel?: string;
  answerLabel?: string;
  items: readonly {
    key: string;
    header?: string;
    question: string;
    findKey?: string;
    attachments?: readonly QuestionAttachment[];
    trailingAttachments?: TrailingQuestionAttachments;
    answerText: string;
    choices?: readonly string[];
    answerAttachments?: readonly string[];
  }[];
}) {
  const open = signal(Boolean(props.pending) || Boolean(props.defaultExpanded));
  let wasPending = Boolean(untracked(() => props.pending));
  effect(() => {
    const isPending = Boolean(props.pending);
    if (wasPending && !isPending && !props.defaultExpanded) {
      queueMicrotask(() => open.set(false));
    }
    wasPending = isPending;
  });
  const expanded = () => Boolean(props.pending) || open();
  const summary = () => buildReceiptCollapsedSummary(props.items);
  const collapsedAttachments = () => (props.answered ? collectReceiptAnswerAttachments(props.items) : []);

  const itemsList = () => (
    <View class="border-t-[0.5px] border-hairline/70">
      <Each of={props.items} key={(item) => item.key}>
        {(item, index) => (
          <View class={`gap-2 px-3 py-2.5 ${index() > 0 ? "border-t-[0.5px] border-hairline/60" : ""}`}>
            <View class="gap-1">
              <If when={Boolean(props.questionLabel) || Boolean(item().header) || props.items.length > 1}>
                <Text
                  class="text-[11px] font-medium text-muted-foreground"
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {[
                    props.items.length > 1 ? String(index() + 1) : "",
                    props.questionLabel ?? "",
                    item().header && item().header !== props.questionLabel ? withLatinSpaces(item().header!) : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </Text>
              </If>
              <View testID="suggested-question" class="min-w-0">
                <FindableText
                  findKey={item().findKey}
                  plain={questionWords(item().question)}
                  attachments={item().attachments}
                  trailingAttachments={item().trailingAttachments}
                  class="text-[13px] font-medium leading-[20px] text-foreground"
                />
              </View>
            </View>
            <If when={!props.pending || (item().choices?.length ?? 0) > 0 || Boolean(item().answerText.trim()) || (item().answerAttachments?.length ?? 0) > 0}>
              <View
                testID="question-receipt-answer-box"
                style={{ borderCurve: "continuous" }}
                class="gap-1 rounded-[10px] bg-foreground/[0.04] px-3 py-2"
              >
                <Text class="text-[11px] font-medium text-muted-foreground">
                  {props.answerLabel ?? t("question.answerLabel")}
                </Text>
                <ReceiptAnswerContent
                  text={item().answerText}
                  choices={item().choices}
                  attachments={item().answerAttachments}
                  answered={props.answered}
                />
              </View>
            </If>
          </View>
        )}
      </Each>
    </View>
  );

  const statusPill = () => (
    <View
      style={{ borderCurve: "continuous" }}
      class={`shrink-0 rounded-full px-2 py-0.5 ${
        props.answered ? "bg-status-running/12" : "bg-foreground/[0.07]"
      }`}
    >
      <Text
        class={`text-[11px] font-medium ${
          props.answered ? "text-status-running" : "text-muted-foreground"
        }`}
      >
        {props.statusLabel}
      </Text>
    </View>
  );

  const originControl = () => (
    <View class="min-w-0 shrink flex-row items-center gap-1.5">
      <View testID="question-receipt-icon" class="shrink-0">
        <Icon name="help" size={16} tone="muted" />
      </View>
      <If
        when={props.onOpenOrigin}
        else={
          <Text
            testID="question-receipt-origin"
            class="min-w-0 shrink text-[12px] font-medium text-muted-foreground"
            style={{ numberOfLines: 1, maxWidth: 200 }}
          >
            {props.originLabel}
          </Text>
        }
      >
        {(onOpen) => (
          <Button
            testID="question-receipt-origin"
            onPress={onOpen()}
            style={{ cursor: INTERACTION_CURSOR.link }}
            class="min-w-0 shrink flex-row items-center gap-0.5 rounded-md px-1 py-0.5 -ml-1 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
          >
            <Text
              class="min-w-0 shrink text-[12px] font-medium text-foreground/85"
              style={{ numberOfLines: 1, maxWidth: 200 }}
            >
              {props.originLabel}
            </Text>
            <Icon name="chevron-right" size={12} tone="muted" />
          </Button>
        )}
      </If>
    </View>
  );

  return (
    <Appear fresh class="w-full">
      <View
        testID={props.testID}
        style={{ borderCurve: "continuous" }}
        class="w-full overflow-hidden rounded-[14px] border-[0.5px] border-hairline bg-card/85"
      >
        <If
          when={Boolean(props.pending)}
          else={
            <Collapsible
              class="w-full"
              open={expanded()}
              reveal
              content={itemsList()}
            >
              <View class="min-h-[40px] flex-row items-center justify-between gap-2 bg-foreground/[0.02] px-3 py-1.5">
                {originControl()}
                <View class="min-w-0 flex-1 flex-row items-center justify-end gap-1.5">
                  <If when={!expanded() && collapsedAttachments().length > 0}>
                    <View testID="question-receipt-summary-attachments" class="shrink-0 flex-row items-center">
                      <AttachmentRun
                        items={collapsedAttachments()}
                        among={collapsedAttachments()}
                        compact
                        maxCompactItems={3}
                      />
                    </View>
                  </If>
                  <Button
                    testID={props.toggleTestID ?? "question-receipt-toggle"}
                    accessibilityLabel={expanded() ? t("question.collapseReceipt") : t("question.expandReceipt")}
                    accessibilityState={{ expanded: expanded() }}
                    onPress={() => open.update((v) => !v)}
                    class="min-w-0 shrink flex-row items-center justify-end gap-2 rounded-md py-0.5 pl-2 pr-0.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
                  >
                    <If when={!expanded() && summary().length > 0}>
                      <Text
                        testID="question-receipt-summary"
                        class="min-w-0 shrink text-[12px] text-muted-foreground"
                        style={{ numberOfLines: 1 }}
                      >
                        {summary()}
                      </Text>
                    </If>
                    <If when={props.items.length > 1}>
                      <Text
                        class="shrink-0 text-[11px] text-muted-foreground"
                        style={{ fontVariant: ["tabular-nums"] }}
                      >
                        {t("question.countBadge", { count: props.items.length })}
                      </Text>
                    </If>
                    {statusPill()}
                    <FoldChevron open={expanded()} />
                  </Button>
                </View>
              </View>
            </Collapsible>
          }
        >
          <View class="flex-row items-center justify-between gap-2 bg-foreground/[0.02] px-3 py-2">
            {originControl()}
            <View class="shrink-0 flex-row items-center gap-1.5">
              <If when={props.items.length > 1}>
                <Text
                  class="text-[11px] text-muted-foreground"
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {t("question.countBadge", { count: props.items.length })}
                </Text>
              </If>
              {statusPill()}
            </View>
          </View>
          {itemsList()}
        </If>
      </View>
    </Appear>
  );
}

export function WorkerQuestionAnswerReceipt(props: {
  payload?: QuestionAnswerRecordPayload | null;
  parsed?: ParsedWorkerQuestionAnswer | null;
  origin?: { label: string; testID?: string; onPress?: () => void } | null;
}) {
  const items = () =>
    props.payload
      ? props.payload.items.map((item, idx) => ({
          key: `worker-qa-${props.payload!.requestId}-${idx}-${item.header}`,
          header: item.header,
          question: item.question,
          answerText: item.answerText,
          answerAttachments: item.attachments,
        }))
      : (props.parsed?.items ?? []).map((item, idx) => ({
          key: `worker-qa-${idx}-${item.header}`,
          header: item.header,
          question: item.question,
          answerText: item.answer,
        }));
  return (
    <View testID="worker-question-receipt" class="w-full">
      <QuestionReceiptCard
        defaultExpanded
        toggleTestID="worker-question-receipt-toggle"
        originLabel={props.origin?.label ?? t("question.answeredSource")}
        onOpenOrigin={props.origin?.onPress}
        questionLabel={t("question.questionLabel")}
        answerLabel={t("question.replyLabel")}
        statusLabel={t("question.answeredBadge")}
        answered
        items={items()}
      />
    </View>
  );
}
