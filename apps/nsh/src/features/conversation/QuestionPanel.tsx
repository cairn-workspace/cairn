import { cleanup, createMotion, effect, keymap, signal, Text, untracked, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import type { CairnTodo } from "../../api/types";
import { mentionsAsText } from "../../lib/mentions";
import {
  answerFor,
  answerText,
  asksApproval,
  formatReviseFeedbackAnswer,
  isSupersededByDiscussion,
  linkedTodoOfCard,
  needsListedChoice,
  type QuestionAnswer,
  type QuestionAttachment,
  type QuestionCard,
  questionAttachmentsUncitedAcrossCard,
  type SettledQuestionReceipt,
  quickAnswersOf,
  reviseOptionOf,
  splitTaskHeading,
} from "../../lib/pending-question";
import {
  activeTodos,
  answerQuestion,
  dismissQuestion,
  mediaViewer,
  showToast,
} from "../../store/app-store";
import {
  clearCollapsedQuestion,
  isQuestionCollapsed,
  setQuestionCollapsed,
} from "../../store/app-store/ui-state";
import { AppScroll } from "../../ui/app-scroll";
import { FloatingSurface } from "../../ui/floating-primitives";
import { Icon } from "../../ui/icons";
import { NativeTooltip } from "../../ui/native-tooltip";
import { FindableText, type TrailingQuestionAttachments } from "./ConversationFind";
import { CardActionPill } from "../../ui/action-card";
import { SheetButton } from "../../ui/settings-parts";
import { ReplyChips } from "../../ui/reply-chips";
import { Reveal } from "../../ui/reveal";
import { FILL, HOVER_FADE, OPTION_ROW } from "../../ui/surface-tokens";
import { openTask } from "../../ui/task-menu";
import { withLatinSpaces } from "../../lib/task-standing";
import {
  isOptionVisuallyHighlighted,
  resolveActiveShortcutTarget,
  type WindowShortcutTarget,
} from "../../lib/window-shortcuts";

export interface QuestionSession {
  readonly card: QuestionCard;
  step: () => number;
  busy: () => boolean;
  collapsed: () => boolean;
  setCollapsed: (next: boolean) => void;
  highlighted: () => number;
  checked: () => readonly string[];
  reviseLabel: () => string | null;
  goTo: (step: number) => void;
  move: (by: number) => void;
  pick: (index: number) => void;
  submit: (typed: string) => boolean;
  startRevise: (label: string) => void;
  cancelRevise: () => void;
  submitPlainRevise: () => void;
  canDismiss: () => boolean;
  dismiss: () => void;
}

export interface QuestionSessionHooks {
  onStartRevise?: (label: string) => void;
  readDraft?: () => string;
}

export function createQuestionSession(
  cardSource: QuestionCard | (() => QuestionCard),
  deliver?: (answers: readonly QuestionAnswer[]) => Promise<unknown>,
  cancel?: () => Promise<unknown>,
  hooks?: QuestionSessionHooks,
): QuestionSession {
  const readCard = typeof cardSource === "function" ? cardSource : () => cardSource;
  const initial = untracked(readCard);
  const sendAnswers = deliver ?? ((answers: readonly QuestionAnswer[]) => answerQuestion(readCard().requestId, answers));
  const sendCancel = cancel ?? (() => dismissQuestion(readCard().requestId));
  const step = signal(0);
  const busy = signal(false);
  const collapsed = () => isQuestionCollapsed(readCard().requestId);
  const setCollapsed = (next: boolean) => setQuestionCollapsed(readCard().requestId, next);
  const highlighted = signal(0);
  const checked = signal<readonly string[]>([]);
  const reviseLabel = signal<string | null>(null);
  const answers: (QuestionAnswer | undefined)[] = initial.questions.map(() => undefined);
  const prompt = () => {
    const questions = readCard().questions;
    return questions[Math.min(step(), Math.max(0, questions.length - 1))]!;
  };
  const canDismiss = () => !needsListedChoice(prompt());
  const goTo = (next: number) => {
    const questions = readCard().questions;
    const to = Math.max(0, Math.min(questions.length - 1, next));
    const earlier = answers[to]?.choices ?? [];
    const options = questions[to]!.options;
    step.set(to);
    checked.set(questions[to]!.multiSelect ? earlier : []);
    highlighted.set(Math.max(0, options.findIndex((o) => earlier.includes(o.label))));
  };
  const deliverAnswers = (payload: readonly QuestionAnswer[]) => {
    const requestId = readCard().requestId;
    busy.set(true);
    void sendAnswers(payload).finally(() => {
      busy.set(false);
      reviseLabel.set(null);
      clearCollapsedQuestion(requestId);
    });
  };
  const startRevise = (label: string) => {
    reviseLabel.set(label);
    hooks?.onStartRevise?.(label);
  };
  const cancelRevise = () => {
    reviseLabel.set(null);
  };
  const submitPlainRevise = () => {
    const label = reviseLabel();
    if (!label || busy()) return;
    deliverAnswers([formatReviseFeedbackAnswer(prompt().header, label, "")]);
  };
  const submit = (typed: string): boolean => {
    if (busy()) return false;
    const revising = reviseLabel();
    if (revising !== null) {
      deliverAnswers([formatReviseFeedbackAnswer(prompt().header, revising, typed)]);
      return true;
    }
    const answer = answerFor(prompt(), { typed, checked: checked(), highlighted: highlighted() });
    if (!answer) {
      if (typed.trim() && needsListedChoice(prompt())) showToast(t("question.needsChoice"));
      return false;
    }
    const total = readCard().questions.length;
    while (answers.length < total) answers.push(undefined);
    if (answers.length > total) answers.length = total;
    const currentStep = Math.min(step(), Math.max(0, total - 1));
    answers[currentStep] = answer;
    const missing = answers.findIndex((a) => a === undefined);
    if (missing >= 0) {
      goTo(missing);
      return true;
    }
    deliverAnswers(answers as QuestionAnswer[]);
    return true;
  };
  return {
    get card() {
      return readCard();
    },
    step,
    busy,
    collapsed,
    setCollapsed,
    highlighted,
    checked,
    reviseLabel,
    goTo,
    move: (by) => {
      const count = prompt().options.length;
      if (count > 0) highlighted.set((highlighted() + by + count) % count);
    },
    pick: (index) => {
      const option = prompt().options[index];
      if (!option || busy()) return;
      highlighted.set(index);
      const reviseOpt = reviseOptionOf(readCard());
      if (reviseOpt && option.label === reviseOpt.label) {
        const draft = hooks?.readDraft?.().trim() ?? "";
        if (draft.length > 0) {
          deliverAnswers([formatReviseFeedbackAnswer(prompt().header, option.label, draft)]);
        } else {
          startRevise(option.label);
        }
        return;
      }
      if (!prompt().multiSelect) {
        submit("");
        return;
      }
      checked.set(checked().includes(option.label) ? checked().filter((c) => c !== option.label) : [...checked(), option.label]);
    },
    submit,
    startRevise,
    cancelRevise,
    submitPlainRevise,
    canDismiss,
    dismiss: () => {
      if (busy()) return;
      if (reviseLabel() !== null) {
        cancelRevise();
        return;
      }
      if (!canDismiss()) return;
      const requestId = readCard().requestId;
      busy.set(true);
      void sendCancel().finally(() => {
        busy.set(false);
        clearCollapsedQuestion(requestId);
      });
    },
  };
}

function isQuestionShortcutScopeActive(expectedKind: WindowShortcutTarget["kind"]): boolean {
  const target = resolveActiveShortcutTarget();
  return target === null || target.kind === expectedKind;
}

function PanelKeys(props: {
  session: QuestionSession;
  typing: boolean;
  shortcutTargetKind: WindowShortcutTarget["kind"];
  onAnswer?: () => void;
  onReturnToOptions?: () => void;
}) {
  const scopeActive = () => isQuestionShortcutScopeActive(props.shortcutTargetKind);
  cleanup(
    keymap.bind(
      {
        escape: () => {
          if (mediaViewer() !== null || !scopeActive()) return;
          props.session.dismiss();
        },
        enter: () => {
          if (mediaViewer() !== null || props.session.busy() || !scopeActive()) return;
          if (props.onAnswer) props.onAnswer();
          else props.session.submit("");
        },
      },
      { when: "always" },
    ),
  );
  return (
    <If when={!props.typing && props.session.reviseLabel() === null && scopeActive()}>
      <OptionKeys
        session={props.session}
        shortcutTargetKind={props.shortcutTargetKind}
        onReturnToOptions={props.onReturnToOptions}
      />
    </If>
  );
}

function OptionKeys(props: {
  session: QuestionSession;
  shortcutTargetKind: WindowShortcutTarget["kind"];
  onReturnToOptions?: () => void;
}) {
  cleanup(
    keymap.bind(
      {
        up: () => {
          if (mediaViewer() !== null || !isQuestionShortcutScopeActive(props.shortcutTargetKind)) return;
          props.onReturnToOptions?.();
          props.session.move(-1);
        },
        down: () => {
          if (mediaViewer() !== null || !isQuestionShortcutScopeActive(props.shortcutTargetKind)) return;
          props.onReturnToOptions?.();
          props.session.move(1);
        },
      },
      { when: "always", overFocused: true },
    ),
  );
  const digitBindings: Record<string, () => void> = {};
  for (let n = 1; n <= 9; n += 1) {
    const idx = n - 1;
    digitBindings[String(n)] = () => {
      if (mediaViewer() !== null || !isQuestionShortcutScopeActive(props.shortcutTargetKind)) return;
      const options = props.session.card.questions[props.session.step()]?.options ?? [];
      if (idx < options.length) {
        props.onReturnToOptions?.();
        props.session.pick(idx);
      }
    };
  }
  cleanup(keymap.bind(digitBindings, { when: "notEditing" }));
  return null;
}

const ATTACHMENT_COLLAPSE_LIMIT = 3;

function trailingQuestionAttachmentsOf(
  items: readonly QuestionAttachment[],
  expanded: boolean,
  onExpandOverflow: () => void,
): TrailingQuestionAttachments | undefined {
  if (items.length === 0) return undefined;
  const overflow = Math.max(0, items.length - ATTACHMENT_COLLAPSE_LIMIT);
  const shown = expanded || overflow === 0 ? items : items.slice(0, ATTACHMENT_COLLAPSE_LIMIT);
  return {
    items: shown,
    overflow: expanded ? 0 : overflow,
    onExpandOverflow,
  };
}

function PagerButton(props: { testID: string; icon: string; label: string; disabled: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      class={`h-6 w-6 items-center justify-center rounded-full ${props.disabled ? "opacity-30" : FILL.idle}`}
    >
      <Icon name={props.icon} size={16} tone="fg" />
    </Button>
  );
}

export function QuestionPanel(props: {
  session: QuestionSession;
  typing: boolean;
  live: boolean;
  composerFocused?: boolean;
  inTaskView?: boolean;
  shortcutTargetKind?: WindowShortcutTarget["kind"];
  queuedCount?: number;
  onOpenTask?: (todo: CairnTodo) => void;
  onAnswer?: () => void;
  onReturnToOptions?: () => void;
}) {
  const open = () => !props.session.collapsed();
  const card = () => props.session.card;
  const total = () => card().questions.length;
  const prompt = () => card().questions[Math.min(props.session.step(), Math.max(0, total() - 1))]!;
  const expandedFor = signal<string | null>(null);
  const expanded = () => expandedFor() === card().requestId;
  const trailingAttachments = () =>
    trailingQuestionAttachmentsOf(
      questionAttachmentsUncitedAcrossCard(card()),
      expanded(),
      () => expandedFor.set(card().requestId),
    );
  const approval = () => asksApproval(prompt());
  const linkedTodo = () => linkedTodoOfCard(card(), activeTodos());
  const clickableTask = () => (!props.inTaskView && props.onOpenTask ? linkedTodo() : null);
  const headingTemplate = () =>
    approval() ? t("approval.fromTask") : card().merge ? t("question.mergeFromTask") : t("question.fromTask");
  const headingParts = () => splitTaskHeading(headingTemplate());
  const plainHeading = () => {
    const task = linkedTodo();
    if (approval()) {
      return !props.inTaskView && task ? t("approval.fromTask", { task: withLatinSpaces(task.title) }) : t("approval.title");
    }
    if (card().merge) {
      return !props.inTaskView && task ? t("question.mergeFromTask", { task: withLatinSpaces(task.title) }) : t("question.mergeTitle");
    }
    if (!props.inTaskView && task) {
      return t("question.fromTask", { task: withLatinSpaces(task.title) });
    }
    return t("question.needsAnswer");
  };
  const queuedCount = () => Math.max(0, props.queuedCount ?? 0);
  const queuedLabel = () =>
    queuedCount() === 1 ? t("question.moreQueuedOne") : t("question.moreQueued", { count: queuedCount() });
  return (
    <FloatingSurface preset="question" testID="question-panel" class="w-full px-2 pb-2 pt-2.5">
      <If when={props.live && open()}>
        <PanelKeys
          session={props.session}
          typing={props.typing}
          shortcutTargetKind={props.shortcutTargetKind ?? "conversation"}
          onAnswer={props.onAnswer}
          onReturnToOptions={props.onReturnToOptions}
        />
      </If>
      <View class="h-8 flex-row items-center gap-2 px-2">
        <Icon name={approval() ? "shield" : card().merge ? "git-merge" : "help"} size={16} tone="fg" />
        <If
          when={open() ? clickableTask() : null}
          else={
            <Text
              testID="question-heading"
              class={`min-w-0 flex-1 text-[13px] ${open() ? "text-muted-foreground" : "text-foreground"}`}
              style={{ numberOfLines: 1 }}
            >
              {open() ? plainHeading() : withLatinSpaces(mentionsAsText(prompt().question))}
            </Text>
          }
        >
          {(task) => (
            <View testID="question-heading" class="min-w-0 flex-1 flex-row items-center">
              <If when={headingParts().prefix.length > 0}>
                <Text
                  class={`shrink-0 text-[13px] text-muted-foreground ${headingParts().prefixSpace ? "mr-1" : ""}`}
                  style={{ numberOfLines: 1 }}
                >
                  {headingParts().prefix}
                </Text>
              </If>
              <Button
                testID="question-open-task"
                accessibilityLabel={t("question.openTaskNamed", { task: withLatinSpaces(task().title) })}
                onPress={() => props.onOpenTask?.(task())}
                style={{ cursor: "default" }}
                class="group min-w-0 shrink flex-row items-center active:opacity-70"
              >
                <Text
                  testID="question-open-task-title"
                  class={`min-w-0 shrink text-[13px] text-muted-foreground ${HOVER_FADE} group-hover:text-foreground`}
                  style={{ numberOfLines: 1, cursor: "default" }}
                >
                  {withLatinSpaces(task().title)}
                </Text>
              </Button>
              <If when={headingParts().suffix.length > 0}>
                <Text
                  class={`shrink-0 text-[13px] text-muted-foreground ${headingParts().suffixSpace ? "ml-1" : ""}`}
                  style={{ numberOfLines: 1 }}
                >
                  {headingParts().suffix}
                </Text>
              </If>
            </View>
          )}
        </If>
        <If when={!open() && card().attachments.length > 0}>
          <View testID="question-attachment-count" class="shrink-0 flex-row items-center gap-1">
            <Icon name="paperclip" size={12} tone="muted" />
            <Text class="text-[12px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
              {String(card().attachments.length)}
            </Text>
          </View>
        </If>
        <If when={queuedCount() > 0}>
          <NativeTooltip text={queuedLabel()} testID="tooltip-question-queue">
            <View
              testID="question-queue-count"
              accessibilityLabel={queuedLabel()}
              class="h-5 min-w-[22px] shrink-0 items-center justify-center rounded-full bg-foreground/[0.08] px-1.5"
            >
              <Text
                class="text-[11px] font-medium text-muted-foreground"
                style={{ fontVariant: ["tabular-nums"] }}
              >
                {`+${queuedCount()}`}
              </Text>
            </View>
          </NativeTooltip>
        </If>
        <If when={total() > 1}>
          <PagerButton testID="question-prev" icon="chevron-left" label={t("question.prev")} disabled={props.session.step() === 0} onPress={() => props.session.goTo(props.session.step() - 1)} />
          <Text testID="question-step" class="text-[12px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
            {`${props.session.step() + 1} / ${total()}`}
          </Text>
          <PagerButton testID="question-next" icon="chevron-right" label={t("question.next")} disabled={props.session.step() === total() - 1} onPress={() => props.session.goTo(props.session.step() + 1)} />
        </If>
        <PagerButton testID="question-collapse" icon={open() ? "chevron-down" : "chevron-up"} label={open() ? t("question.collapse") : t("question.expand")} disabled={false} onPress={() => props.session.setCollapsed(open())} />
      </View>
      <Reveal open={open()}>
        <AppScroll testID="question-body-scroll" style={{ maxHeight: 200 }}>
        <View testID="question-text" class="px-2 pb-2.5 pt-2">
          <FindableText
            plain={withLatinSpaces(prompt().question)}
            attachments={card().attachments}
            trailingAttachments={trailingAttachments()}
            class="text-[14px] leading-[23px] text-foreground"
          />
        </View>
        <If when={prompt().command}>
          {(command) => (
            <View class="mx-2 mb-2.5 rounded-[10px] bg-foreground/[0.06] px-3 py-2" style={{ borderCurve: "continuous" }}>
              <Text
                testID="question-command"
                class="font-mono text-[12px] leading-[18px] text-foreground/85"
                style={{ numberOfLines: 6, userSelect: "text" }}
              >
                {command()}
              </Text>
            </View>
          )}
        </If>
        <If when={props.session.reviseLabel()}>
          {(label) => (
            <View
              testID="question-revise-banner"
              class="mx-2 mb-2 flex-row flex-wrap items-center gap-2 rounded-[10px] bg-foreground/[0.05] px-3 py-2"
              style={{ borderCurve: "continuous" }}
            >
              <Text class="min-w-0 flex-1 text-[13px] leading-[18px] text-foreground">
                {t("question.reviseBanner", { label: withLatinSpaces(label()) })}
              </Text>
              <Button
                testID="question-revise-send-plain"
                disabled={props.session.busy()}
                onPress={props.session.submitPlainRevise}
                class={`h-6 shrink-0 items-center justify-center rounded-full px-2.5 ${FILL.idle} active:bg-foreground/[0.14]`}
              >
                <Text class="text-[12px] text-foreground">{t("question.reviseSendPlain")}</Text>
              </Button>
              <Button
                testID="question-revise-back"
                disabled={props.session.busy()}
                onPress={props.session.cancelRevise}
                class={`h-6 shrink-0 items-center justify-center rounded-full px-2.5 ${FILL.idle} active:bg-foreground/[0.14]`}
              >
                <Text class="text-[12px] text-muted-foreground">{t("question.reviseBack")}</Text>
              </Button>
            </View>
          )}
        </If>
        </AppScroll>
        <View class="pt-1">
        <Each of={prompt().options} key={(o) => o.label}>
          {(option, index) => (
            <Button
              testID={`question-option-${index() + 1}`}
              accessibilityLabel={option().label}
              selected={
                prompt().multiSelect
                  ? props.session.checked().includes(option().label)
                  : isOptionVisuallyHighlighted({
                      multiSelect: false,
                      typing: props.typing,
                      composerFocused: props.composerFocused,
                      highlightedIndex: props.session.highlighted(),
                      optionIndex: index(),
                    })
              }
              onPress={() => props.session.pick(index())}
              style={{ borderCurve: "continuous" }}
              class={`min-h-9 flex-row items-center gap-2.5 rounded-[10px] px-2 py-1.5 active:bg-foreground/[0.14] ${
                isOptionVisuallyHighlighted({
                  multiSelect: Boolean(prompt().multiSelect),
                  typing: props.typing,
                  composerFocused: props.composerFocused,
                  highlightedIndex: props.session.highlighted(),
                  optionIndex: index(),
                })
                  ? FILL.selected
                  : FILL.idle
              }`}
            >
              <If when={prompt().multiSelect}>
                <View
                  class={`h-4 w-4 items-center justify-center rounded-[5px] ${
                    props.session.checked().includes(option().label) ? "bg-primary" : "border border-foreground/[0.28]"
                  }`}
                >
                  <If when={props.session.checked().includes(option().label)}>
                    <Icon name="check" size={12} tone="primary-fg" />
                  </If>
                </View>
              </If>
              <If when={!prompt().multiSelect}>
                <Text class="w-2 text-[12px] text-muted-foreground/70" style={{ fontVariant: ["tabular-nums"] }}>{index() + 1}</Text>
              </If>
              <Text class={`shrink-0 ${OPTION_ROW.label}`}>{withLatinSpaces(option().label)}</Text>
              <Text class={`min-w-0 flex-1 ${OPTION_ROW.detail}`} style={{ numberOfLines: 2 }}>
                {withLatinSpaces([option().recommended ? t("question.recommended") : "", option().description ?? ""].filter(Boolean).join(" · "))}
              </Text>
            </Button>
          )}
        </Each>
        </View>
      </Reveal>
    </FloatingSurface>
  );
}

export function QuestionActions(props: { session: QuestionSession; onAnswer: () => void }) {
  const last = () => props.session.step() === props.session.card.questions.length - 1;
  const label = () => {
    if (props.session.reviseLabel() !== null) return t("question.reviseSubmit");
    return last() ? t("question.answer") : t("question.nextQuestion");
  };
  return (
    <View class="shrink-0 flex-row items-center gap-1.5">
      <If when={props.session.canDismiss()}>
        <CardActionPill
          testID="question-dismiss"
          label={t("question.skip")}
          keys={["Esc"]}
          disabled={props.session.busy()}
          onPress={props.session.dismiss}
        />
      </If>
      <SheetButton
        testID="question-answer"
        label={label()}
        keys={["↵"]}
        primary
        busy={props.session.busy()}
        onPress={props.onAnswer}
      />
    </View>
  );
}

function SuggestedAnswers(props: { card: QuestionCard; session: QuestionSession | null; typing: boolean }) {
  const answers = () => quickAnswersOf(props.card) ?? [];
  return (
    <ReplyChips
      testID="suggested-answers"
      itemID="suggested-answer"
      label={t("question.suggested")}
      replies={answers().map((answer) => answer.label)}
      disabled={!props.session || props.session.busy()}
      keyed={!props.typing}
      onPick={(index) => props.session?.pick(answers()[index]?.index ?? 0)}
    />
  );
}

const SETTLE_MS = 240;
const SETTLE_FADE_MS = 100;

export function QuestionInConversation(props: { card: QuestionCard; session: QuestionSession | null; typing: boolean }) {
  const quick = quickAnswersOf(props.card) !== null;
  const settled = () => !quick || props.card.status !== "pending";
  const asking = signal(!settled());
  const buttons = createMotion({ initial: { opacity: 1 } });
  effect(() => {
    const done = settled();
    untracked(() => {
      if (!done) {
        buttons.reset();
        asking.set(true);
        return;
      }
      if (!asking()) return;
      void buttons.play({ keyframes: { opacity: [0] }, duration: SETTLE_FADE_MS, easing: "easeOut" }).then(({ finished }) => {
        if (finished && settled()) asking.set(false);
      });
    });
  });
  const expandedFor = signal<string | null>(null);
  const expanded = () => expandedFor() === props.card.requestId;
  const trailingAttachments = () =>
    trailingQuestionAttachmentsOf(
      questionAttachmentsUncitedAcrossCard(props.card),
      expanded(),
      () => expandedFor.set(props.card.requestId),
    );
  return (
    <View testID={settled() ? `question-receipt-${props.card.requestId}` : undefined} class="w-full gap-2">
      <Each of={props.card.questions} key={(q) => q.question}>
        {(question, index) => (
          <QuestionLine
            findKey={`question-${props.card.requestId}-${index()}`}
            question={question().question}
            attachments={props.card.attachments}
            trailingAttachments={index() === 0 ? trailingAttachments() : undefined}
            outcome={settled() ? outcomeOf(props.card, index()) : null}
            answered={props.card.status === "answered"}
          />
        )}
      </Each>
      <If when={asking()}>
        <View class={settled() ? "absolute left-0 top-[31px]" : ""} style={{ opacity: buttons.opacity, pointerEvents: settled() ? "none" : "auto" }}>
          <SuggestedAnswers card={props.card} session={props.session} typing={props.typing} />
        </View>
      </If>
    </View>
  );
}

function outcomeOf(card: QuestionCard, index: number): string {
  if (card.status === "pending") return asksApproval(card.questions[index]!) ? t("approval.waiting") : t("question.pending");
  if (card.status === "answered") return answerText(card.answers[index]);
  if (isSupersededByDiscussion(card)) return t("question.supersededByDiscussion");
  return card.replaced ? t("question.replaced") : t("question.unanswered");
}

function QuestionLine(props: {
  findKey?: string;
  question: string;
  attachments?: readonly QuestionAttachment[];
  trailingAttachments?: TrailingQuestionAttachments;
  outcome: string | null;
  answered: boolean;
}) {
  return (
    <View class="flex-row items-start gap-2">
      <If when={props.outcome !== null}>
        <View testID="question-receipt-icon" class="mt-[3.5px] shrink-0">
          <Icon name="help" size={16} tone="muted" />
        </View>
      </If>
      <View testID="suggested-question" class="min-w-0 shrink">
        <FindableText
          findKey={props.findKey}
          plain={withLatinSpaces(props.question)}
          attachments={props.attachments}
          trailingAttachments={props.trailingAttachments}
          class={`text-[14px] leading-[23px] ${props.outcome === null ? "font-medium text-foreground" : "text-foreground"}`}
        />
      </View>
      <If when={props.outcome !== null}>
        <Outcome text={props.outcome ?? ""} answered={props.answered} />
      </If>
    </View>
  );
}

function Outcome(props: { text: string; answered: boolean }) {
  const arrive = createMotion({ enter: { keyframes: { opacity: [0, 1] }, duration: SETTLE_MS, easing: "easeOut" } });
  return (
    <View class="max-w-[50%] shrink-0" style={{ opacity: arrive.opacity }}>
      <Text class={`text-[14px] leading-[23px] ${props.answered ? "text-muted-foreground" : "text-muted-foreground/70"}`}>{props.text}</Text>
    </View>
  );
}

export function SettledQuestionReceiptRow(props: { receipt: SettledQuestionReceipt }) {
  const linkedTodo = () =>
    props.receipt.todoId ? activeTodos().find((todo) => todo.id === props.receipt.todoId) ?? null : null;
  const title = () => linkedTodo()?.title ?? props.receipt.taskTitle ?? props.receipt.question;
  return (
    <View
      testID={`settled-receipt-${props.receipt.requestId}`}
      style={{ borderCurve: "continuous" }}
      class="w-full flex-row items-center gap-2 rounded-[10px] border border-foreground/[0.08] bg-foreground/[0.03] px-3 py-2"
    >
      <Icon name={props.receipt.dismissed ? "help" : "check"} size={16} tone={props.receipt.dismissed ? "muted" : "fg"} />
      <Text
        testID={`settled-receipt-title-${props.receipt.requestId}`}
        class="min-w-0 flex-1 text-[13px] leading-[19px] text-foreground"
        style={{ numberOfLines: 1 }}
      >
        {withLatinSpaces(title())}
      </Text>
      <Text
        testID={`settled-receipt-answer-${props.receipt.requestId}`}
        class="shrink-0 text-[13px] leading-[19px] text-muted-foreground"
        style={{ numberOfLines: 1 }}
      >
        {withLatinSpaces(props.receipt.answer)}
      </Text>
      <If when={Boolean(props.receipt.statusLabel)}>
        <View class="shrink-0 rounded-full bg-foreground/[0.07] px-2 py-0.5">
          <Text
            testID={`settled-receipt-status-${props.receipt.requestId}`}
            class="text-[11px] font-medium text-muted-foreground"
          >
            {props.receipt.statusLabel}
          </Text>
        </View>
      </If>
      <If when={Boolean(props.receipt.todoId)}>
        <Button
          testID={`settled-receipt-task-${props.receipt.requestId}`}
          onPress={() => {
            const todo = linkedTodo();
            if (todo) return openTask(todo);
            if (props.receipt.todoId) {
              openTask({
                id: props.receipt.todoId,
                title: props.receipt.taskTitle ?? title(),
                projectId: null,
              });
            }
          }}
          class={`shrink-0 flex-row items-center gap-0.5 rounded-[7px] px-1.5 py-0.5 ${FILL.idle} active:bg-foreground/[0.12]`}
        >
          <Text class="text-[12px] font-medium text-foreground">{t("question.receiptOpenTask")}</Text>
          <Icon name="chevron-right" size={12} tone="muted" />
        </Button>
      </If>
    </View>
  );
}
