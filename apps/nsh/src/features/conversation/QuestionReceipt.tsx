import { Text, View } from "nsh";
import type { QuestionAnswerRecordPayload } from "../../../../../packages/shared/src/protocol/question-answer-record";
import { t } from "../../i18n";
import { splitMessageAttachments } from "../../lib/message-attachments";
import type { ParsedWorkerQuestionAnswer, QuestionAttachment } from "../../lib/pending-question";
import { questionWords, withLatinSpaces } from "../../lib/task-standing";
import { Appear } from "../../ui/appear";
import { DividerAction, QuietDetail, QuietLine } from "../../ui/event-divider";
import { TEXT_SELECTION_CLASS } from "../../ui/surface-tokens";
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
        <View class="gap-0.5">
          <Each of={props.choices ?? []} key={(c) => c}>
            {(choice) => (
              <Text class="text-[13px] leading-[20px] text-foreground" style={{ userSelect: "text" }}>
                {withLatinSpaces(choice())}
              </Text>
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
  const itemsList = () => (
    <View class="gap-3">
      <Each of={props.items} key={(item) => item.key}>
        {(item, index) => (
          <View class="gap-1.5">
            <View class="gap-1">
              <If when={Boolean(item().header) || props.items.length > 1}>
                <Text
                  class="text-[11px] font-medium text-muted-foreground"
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {[
                    props.items.length > 1 ? String(index() + 1) : "",
                    item().header ? withLatinSpaces(item().header!) : "",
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
                  class="text-[13px] leading-[20px] text-muted-foreground"
                />
              </View>
            </View>
            <If when={!props.pending || (item().choices?.length ?? 0) > 0 || Boolean(item().answerText.trim()) || (item().answerAttachments?.length ?? 0) > 0}>
              <View
                testID="question-receipt-answer"
              >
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

  const line = (pending: boolean) => (
    <QuietLine
      testID="question-line"
      toggleTestID={props.toggleTestID ?? "question-receipt-toggle"}
      label={[props.statusLabel, props.originLabel].filter(Boolean).join(" · ")}
      defaultOpen={pending || Boolean(props.defaultExpanded)}
      detail={() => (
        <QuietDetail>
          {itemsList()}
          <If when={props.onOpenOrigin}>
            {(onOpen) => (
              <View class="-ml-2 flex-row">
                <DividerAction testID="question-receipt-origin" label={t("question.openTask")} onPress={onOpen()} />
              </View>
            )}
          </If>
        </QuietDetail>
      )}
    />
  );

  return (
    <Appear fresh class="w-full">
      <View testID={props.testID ?? "question-receipt"} class="w-full">
        <If when={props.pending} else={line(false)}>
          {line(true)}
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
        originLabel={props.origin?.label ?? ""}
        onOpenOrigin={props.origin?.onPress}
        statusLabel={t("question.answeredBadge")}
        answered
        items={items()}
      />
    </View>
  );
}
