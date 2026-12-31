import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import { splitMessageAttachments } from "../../lib/message-attachments";
import type { ParsedWorkerQuestionAnswer, QuestionAttachment } from "../../lib/pending-question";
import { withLatinSpaces } from "../../lib/task-standing";
import { Appear } from "../../ui/appear";
import { Icon } from "../../ui/icons";
import { SentMention } from "../../ui/mention-chip";
import { INTERACTION_CURSOR, TEXT_SELECTION_CLASS } from "../../ui/surface-tokens";
import { FindableText, type TrailingQuestionAttachments } from "./ConversationFind";
import { AttachmentImage, AttachmentStack, ReplyFile } from "./MessageAttachments";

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
  const singleImg = () => {
    const items = media();
    const first = items[0];
    return items.length === 1 && first?.kind === "image" ? first : null;
  };
  const singleFile = () => {
    const items = media();
    const first = items[0];
    return items.length === 1 && first?.kind === "file" ? first : null;
  };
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
      <If when={singleImg()}>
        {(img) => <AttachmentImage image={img()} maxWidth={280} align="start" />}
      </If>
      <If when={singleFile()}>
        {(file) => <ReplyFile part={file()} align="start" />}
      </If>
      <If when={media().length > 1}>
        <AttachmentStack items={media()} />
      </If>
    </View>
  );
}

export function QuestionReceiptCard(props: {
  testID?: string;
  originLabel: string;
  onOpenOrigin?: () => void;
  statusLabel: string;
  answered: boolean;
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
  sharedAttachments?: readonly QuestionAttachment[];
}) {
  return (
    <Appear fresh>
    <View
      testID={props.testID}
      style={{ borderCurve: "continuous" }}
      class="w-full overflow-hidden rounded-[14px] border-[0.5px] border-hairline bg-card/85"
    >
      <View class="flex-row items-center justify-between gap-2 border-b-[0.5px] border-hairline/70 bg-foreground/[0.02] px-3 py-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
          <View testID="question-receipt-icon" class="shrink-0">
            <Icon name="help" size={16} tone="muted" />
          </View>
          <If
            when={props.onOpenOrigin}
            else={
              <Text
                testID="question-receipt-origin"
                class="min-w-0 shrink text-[12px] font-medium text-muted-foreground"
                style={{ numberOfLines: 1 }}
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
                  style={{ numberOfLines: 1 }}
                >
                  {props.originLabel}
                </Text>
                <Icon name="chevron-right" size={12} tone="muted" />
              </Button>
            )}
          </If>
        </View>
        <View class="shrink-0 flex-row items-center gap-1.5">
          <If when={props.items.length > 1}>
            <Text
              class="text-[11px] text-muted-foreground"
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {t("question.countBadge", { count: props.items.length })}
            </Text>
          </If>
          <View
            style={{ borderCurve: "continuous" }}
            class={`rounded-full px-2 py-0.5 ${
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
        </View>
      </View>

      <View>
        <Each of={props.items} key={(item) => item.key}>
          {(item, index) => (
            <View class={`gap-2 px-3 py-2.5 ${index() > 0 ? "border-t-[0.5px] border-hairline/60" : ""}`}>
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
                    plain={withLatinSpaces(item().question)}
                    attachments={item().attachments}
                    trailingAttachments={item().trailingAttachments}
                    class="text-[13px] font-medium leading-[20px] text-foreground"
                  />
                </View>
              </View>
              <View
                style={{ borderCurve: "continuous" }}
                class="gap-1 rounded-[10px] bg-foreground/[0.04] px-3 py-2"
              >
                <Text class="text-[11px] font-medium text-muted-foreground">
                  {t("question.answerLabel")}
                </Text>
                <ReceiptAnswerContent
                  text={item().answerText}
                  choices={item().choices}
                  attachments={item().answerAttachments}
                  answered={props.answered}
                />
              </View>
            </View>
          )}
        </Each>
      </View>

      <If when={(props.sharedAttachments?.length ?? 0) > 0}>
        <View
          testID="question-receipt-card-attachments"
          class="flex-row flex-wrap items-center gap-1.5 border-t-[0.5px] border-hairline/60 bg-foreground/[0.015] px-3 py-2"
        >
          <Text class="shrink-0 text-[11px] font-medium text-muted-foreground">
            {t("question.sharedAttachmentsLabel")}
          </Text>
          <Each of={props.sharedAttachments ?? []} key={(a) => a.attachmentId}>
            {(att) => (
              <SentMention
                testID={`question-attachment-${att().attachmentId}`}
                maxWidth={280}
                mention={{ kind: "attachment", id: att().attachmentId, label: att().label }}
                attachments={props.sharedAttachments}
              />
            )}
          </Each>
        </View>
      </If>
    </View>
    </Appear>
  );
}

export function WorkerQuestionAnswerReceipt(props: {
  parsed: ParsedWorkerQuestionAnswer;
  origin?: { label: string; testID?: string; onPress?: () => void } | null;
}) {
  return (
    <View testID="worker-question-receipt" class="w-full max-w-[82%] self-end">
      <QuestionReceiptCard
        originLabel={props.origin?.label ?? t("question.receiptTitle")}
        onOpenOrigin={props.origin?.onPress}
        statusLabel={t("question.answeredBadge")}
        answered
        items={props.parsed.items.map((item, idx) => ({
          key: `worker-qa-${idx}-${item.header}`,
          header: item.header,
          question: item.question,
          answerText: item.answer,
        }))}
      />
    </View>
  );
}
