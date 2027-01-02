import { cleanup, computed, createMotion, effect, keymap, signal, Text, untracked, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import { evalReadOnly } from "../../lib/eval-readonly";
import type { CairnTodo } from "../../api/types";
import { mentionsAsText } from "../../lib/mentions";
import {
  answerText,
  askAttachmentScope,
  asksApproval,
  formatReviseFeedbackAnswer,
  isSupersededByDiscussion,
  linkedTodoOfCard,
  needsListedChoice,
  type QuestionAnswer,
  type QuestionAttachment,
  type QuestionCard,
  questionAttachmentsForPrompt,
  questionAttachmentsUncitedAcrossCard,
  questionHasPerQuestionAttachments,
  questionPage,
  questionUnboundCardAttachments,
  quickAnswersOf,
  reviseOptionOf,
  splitTaskHeading,
} from "../../lib/pending-question";
import {
  type Answering,
  answered,
  answerNow,
  chosen,
  currentStep,
  finalAnswers,
  fitted,
  highlightedAt,
  moved,
  nextOpenStep,
  NOTHING_ANSWERED,
  revising,
  skipped,
  toggled,
  typed,
  wentTo,
} from "../../lib/question-answering";
import { takeQuestionAttachmentsForScope } from "../../lib/question-answer-attachments";
import {
  allTodos,
  answerQuestion,
  dismissQuestion,
  enlargeQuestionPage,
  mediaViewer,
  pageOpenInPanel,
  pendingAttachmentsFor,
  setPendingAttachmentsFor,
  showToast,
  uploadDroppedUris,
} from "../../store/app-store";
import {
  clearCollapsedQuestion,
  isQuestionCollapsed,
  setQuestionCollapsed,
} from "../../store/app-store/ui-state";
import { AppScroll } from "../../ui/app-scroll";
import { FloatingSurface } from "../../ui/floating-primitives";
import { Icon } from "../../ui/icons";
import { KeyCaps } from "../../ui/key-cap";
import { NativeTooltip } from "../../ui/native-tooltip";
import { Tag } from "../../ui/primitives";
import { openTask } from "../../ui/task-menu";
import { FindableText, type TrailingQuestionAttachments } from "./ConversationFind";
import { PageBlock } from "./LiveBlocks";
import { QuestionReceiptCard } from "./QuestionReceipt";
import { CardActionPill } from "../../ui/action-card";
import { SheetButton } from "../../ui/settings-parts";
import { SentMention } from "../../ui/mention-chip";
import { ReplyChips } from "../../ui/reply-chips";
import { Reveal, SmoothDockSwitch } from "../../ui/reveal";
import { FILL, OPTION_ROW } from "../../ui/surface-tokens";
import { questionWords, withLatinSpaces } from "../../lib/task-standing";
import {
  isOptionVisuallyHighlighted,
  resolveActiveShortcutTarget,
  type WindowShortcutTarget,
} from "../../lib/window-shortcuts";

const questionSessionStore = new Map<string, Answering>();

export function resetQuestionSessionStore(): void {
  questionSessionStore.clear();
}

function clearStepAttachmentScopes(requestId: string, count: number): void {
  for (let i = 0; i < count; i += 1) {
    const scope = askAttachmentScope(requestId, i);
    if (pendingAttachmentsFor(scope).length > 0) setPendingAttachmentsFor(scope, []);
  }
}

export interface QuestionSession {
  readonly card: QuestionCard;
  step: () => number;
  busy: () => boolean;
  collapsed: () => boolean;
  setCollapsed: (next: boolean) => void;
  draft: () => string;
  setDraft: (next: string) => void;
  clearDraft: () => void;
  highlighted: () => number;
  checked: () => readonly string[];
  skippedStep: (index: number) => boolean;
  pickedOption: () => number | null;
  answeredStep: (index: number) => boolean;
  reviseLabel: () => string | null;
  goTo: (step: number) => void;
  move: (by: number) => void;
  pick: (index: number) => void;
  submit: (typed?: string, attachments?: readonly string[]) => boolean;
  startRevise: (label: string) => void;
  cancelRevise: () => void;
  submitPlainRevise: () => void;
  canDismiss: () => boolean;
  dismiss: () => void;
}

export interface QuestionSessionHooks {
  onStartRevise?: (label: string) => void;
  readDraft?: () => string;
  takeAttachments?: () => { ok: true; tokens: string[]; clear: () => void } | { ok: false };
}

export function createQuestionSession(
  cardSource: QuestionCard | (() => QuestionCard),
  deliver?: (answers: readonly QuestionAnswer[]) => Promise<unknown>,
  cancel?: () => Promise<unknown>,
  hooks?: QuestionSessionHooks,
): QuestionSession {
  const readCard = typeof cardSource === "function" ? cardSource : () => cardSource;
  const initial = untracked(readCard);
  const requestId = initial.requestId;
  const sendAnswers = deliver ?? ((answers: readonly QuestionAnswer[]) => answerQuestion(readCard().requestId, answers));
  const sendCancel = cancel ?? (() => dismissQuestion(readCard().requestId));

  const prompts = () => readCard().questions;
  const stored = signal<Answering>((initial.status === "pending" && questionSessionStore.get(requestId)) || NOTHING_ANSWERED);
  if (initial.status !== "pending") questionSessionStore.delete(requestId);
  const state = computed(() => fitted(stored(), prompts().length));
  const change = (act: (now: Answering) => Answering) =>
    untracked(() => {
      const next = act(state());
      stored.set(next);
      if (readCard().status === "pending") questionSessionStore.set(requestId, next);
    });
  const prompt = () => prompts()[state().step]!;
  const clearAllPersisted = () => {
    questionSessionStore.delete(requestId);
    clearCollapsedQuestion(requestId);
    if (!hooks?.takeAttachments) clearStepAttachmentScopes(requestId, prompts().length);
  };

  const busy = signal(false);
  const collapsed = () => isQuestionCollapsed(readCard().requestId);
  const setCollapsed = (next: boolean) => setQuestionCollapsed(readCard().requestId, next);
  const step = computed(() => state().step);
  const draft = computed(() => currentStep(state()).draft);
  const highlighted = computed(() => currentStep(state()).highlighted);
  const checked = computed(() => currentStep(state()).checked);
  const pickedOption = computed(() => currentStep(state()).picked);
  const reviseLabel = computed(() => state().reviseLabel);
  const canDismiss = () => !needsListedChoice(prompt());

  const readStepAttachments = (idx: number): { ok: true; tokens: string[]; clear: () => void } | { ok: false } => {
    if (hooks?.takeAttachments) return hooks.takeAttachments();
    return takeQuestionAttachmentsForScope(askAttachmentScope(readCard().requestId, idx));
  };

  const collectAllStepAttachments = (): string[][] | null => {
    if (hooks?.takeAttachments) return [];
    const tokensByStep: string[][] = [];
    for (let i = 0; i < prompts().length; i += 1) {
      const taken = takeQuestionAttachmentsForScope(askAttachmentScope(readCard().requestId, i));
      if (!taken.ok) return null;
      tokensByStep.push(taken.tokens);
    }
    return tokensByStep;
  };

  const deliverAnswers = (payload: readonly QuestionAnswer[], hookClear?: () => void) => {
    hookClear?.();
    busy.set(true);
    void sendAnswers(payload)
      .then((res) => {
        clearAllPersisted();
        return res;
      })
      .finally(() => {
        busy.set(false);
        stored.update((now) => revising(now, null));
      });
  };
  const deliverRevise = (label: string, text: string, attachments?: readonly string[], clear?: () => void) => {
    deliverAnswers([formatReviseFeedbackAnswer(prompt().header, label, text, attachments)], clear);
    change((now) => typed(now, prompt(), ""));
  };
  const startRevise = (label: string) => {
    change((now) => revising(now, label));
    hooks?.onStartRevise?.(label);
  };
  const cancelRevise = () => change((now) => revising(now, null));
  const submitPlainRevise = () => {
    const label = reviseLabel();
    if (!label || busy()) return;
    deliverAnswers([formatReviseFeedbackAnswer(prompt().header, label, "")]);
  };
  const submit = (written?: string, attachments?: readonly string[]): boolean => {
    if (busy()) return false;
    const text = written ?? draft();
    const taken = attachments === undefined ? readStepAttachments(step()) : undefined;
    if (taken && !taken.ok) return false;
    const tokens = attachments ?? taken?.tokens;
    const label = reviseLabel();
    if (label !== null) {
      deliverRevise(label, text, tokens, taken?.clear);
      return true;
    }
    const answer = answerNow(state(), prompt(), text, tokens);
    if (answer === "needs-choice") showToast(t("question.needsChoice"));
    if (answer === null || answer === "needs-choice") return false;
    change((now) => answered(now, prompt(), answer, text));
    const open = nextOpenStep(state());
    if (open !== null) {
      change((now) => wentTo(now, prompts(), open));
      return true;
    }
    const byStep = attachments === undefined ? collectAllStepAttachments() : [];
    if (!byStep) return false;
    deliverAnswers(finalAnswers(state(), prompts(), byStep), hooks?.takeAttachments ? taken?.clear : undefined);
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
    draft,
    setDraft: (next) => change((now) => typed(now, prompt(), next)),
    clearDraft: () => change((now) => typed(now, prompt(), "")),
    highlighted,
    checked,
    skippedStep: (index) => state().steps[index]?.answer?.skipped === true,
    pickedOption,
    answeredStep: (index) => {
      const answer = state().steps[index]?.answer;
      return answer !== undefined && answer.skipped !== true;
    },
    reviseLabel,
    goTo: (next) => change((now) => wentTo(now, prompts(), next)),
    move: (by) => change((now) => moved(now, prompt(), by)),
    pick: (index) => {
      const option = prompt().options[index];
      if (!option || busy()) return;
      if (reviseOptionOf(readCard())?.label === option.label) {
        change((now) => highlightedAt(now, index));
        const text = draft().trim() || (hooks?.readDraft?.().trim() ?? "");
        const taken = readStepAttachments(step());
        if (!taken.ok) return;
        if (text.length > 0 || taken.tokens.length > 0) deliverRevise(option.label, text, taken.tokens, taken.clear);
        else startRevise(option.label);
        return;
      }
      if (prompt().multiSelect) {
        change((now) => toggled(now, prompt(), index));
        return;
      }
      change((now) => chosen(now, index));
      submit("");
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
      if (prompts().length > 1) {
        change((now) => skipped(now, prompt()));
        const open = nextOpenStep(state());
        if (open !== null) {
          change((now) => wentTo(now, prompts(), open));
          return;
        }
        if (state().steps.some(({ answer }) => answer?.skipped !== true)) {
          const byStep = collectAllStepAttachments();
          if (byStep) deliverAnswers(finalAnswers(state(), prompts(), byStep));
          return;
        }
      }
      busy.set(true);
      void sendCancel().finally(() => {
        busy.set(false);
        clearAllPersisted();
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
const PAGE_HEIGHT = 300;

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
  typing?: boolean;
  live: boolean;
  composerFocused?: boolean;
  inTaskView?: boolean;
  chatHasDraft?: boolean;
  hasQuestionDraft?: boolean;
  shortcutTargetKind?: WindowShortcutTarget["kind"];
  queuedCount?: number;
  onOpenTask?: (todo: CairnTodo) => void;
  onAnswer?: () => void;
  onReturnToOptions?: () => void;
  onActivateQuestionMode?: () => void;
  onToggleCollapse?: () => void;
  onCollapsedPillEnter?: () => void;
  onCollapsedPillLeave?: () => void;
}) {
  const open = () => !props.session.collapsed();
  const card = () => props.session.card;
  const total = () => card().questions.length;
  const prompt = () => card().questions[Math.min(props.session.step(), Math.max(0, total() - 1))]!;
  const expandedFor = signal<string | null>(null);
  const expandKey = () => `${card().requestId}:${props.session.step()}`;
  const expanded = () => expandedFor() === expandKey();
  const promptAttachmentList = () => {
    const base = questionHasPerQuestionAttachments(card())
      ? questionAttachmentsForPrompt(card(), props.session.step())
      : questionAttachmentsUncitedAcrossCard(card());
    const shared = total() > 1 && questionHasPerQuestionAttachments(card())
      ? questionUnboundCardAttachments(card())
      : [];
    if (shared.length === 0) return base;
    const seen = new Set(base.map((a) => a.attachmentId));
    return [...base, ...shared.filter((a) => !seen.has(a.attachmentId))];
  };
  const promptAttachmentPool = () => {
    const own = prompt().attachments ?? [];
    if (own.length === 0) return card().attachments;
    const seen = new Set(own.map((a) => a.attachmentId));
    return [...own, ...card().attachments.filter((a) => !seen.has(a.attachmentId))];
  };
  const page = () => {
    const file = questionPage(card(), props.session.step());
    return file && !pageOpenInPanel(file.attachmentId) ? file : null;
  };
  const trailingAttachments = () =>
    trailingQuestionAttachmentsOf(
      promptAttachmentList().filter((file) => file.attachmentId !== page()?.attachmentId),
      expanded(),
      () => expandedFor.set(expandKey()),
    );
  const askScope = () => askAttachmentScope(card().requestId, props.session.step());
  const canAttach = () => !needsListedChoice(prompt());
  const isTyping = () => (props.typing ?? false) || props.session.draft().trim().length > 0;
  const isInputFocused = () => Boolean(props.composerFocused);
  const returnToOptions = () => {
    props.onReturnToOptions?.();
  };
  effect(() => {
    if (props.session.reviseLabel() !== null && open()) {
      queueMicrotask(() => props.onActivateQuestionMode?.());
    }
  });
  const submitCard = () => {
    if (props.onAnswer) props.onAnswer();
    else props.session.submit();
  };
  const approval = () => asksApproval(prompt());
  const linkedTodo = () => linkedTodoOfCard(card(), allTodos());
  const originWorker = () => {
    const origin = card().origin;
    if (origin?.kind === "worker") return { todoId: origin.todoId, title: origin.title, todo: linkedTodo() };
    if (origin?.kind === "coordinator") return null;
    const task = linkedTodo();
    return task ? { todoId: task.id, title: task.title, todo: task } : null;
  };
  const showWorkerChip = () => (!props.inTaskView ? originWorker() : null);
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
  const toggleCollapse = () => {
    if (props.onToggleCollapse) props.onToggleCollapse();
    else props.session.setCollapsed(open());
  };
  return (
    <SmoothDockSwitch
      stateKey={open()}
      class="w-full"
      style={open() ? undefined : { pointerEvents: "box-none" }}
    >
      <View
        class="w-full"
        style={open() ? undefined : { pointerEvents: "box-none" }}
        onFileDrop={(e) => {
          if (open() && canAttach()) void uploadDroppedUris(e.uris, askScope());
        }}
      >
        <If
          when={open()}
          else={
            <View class="w-full items-end" style={{ pointerEvents: "box-none" }}>
              <FloatingSurface
                preset="pill"
                testID="question-panel"
                class="max-w-[380px]"
              >
                <Button
                  testID="question-collapse"
                  accessibilityLabel={t("question.expand")}
                  onMouseEnter={props.onCollapsedPillEnter}
                  onMouseLeave={props.onCollapsedPillLeave}
                  onPress={toggleCollapse}
                  class="h-8 flex-row items-center gap-1.5 rounded-full pl-2.5 pr-2 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
                >
                  <Icon name={approval() ? "shield" : "help"} size={16} tone="fg" />
                  <Text
                    testID="question-heading"
                    class="min-w-0 shrink text-[12px] font-medium text-foreground"
                    style={{ numberOfLines: 1, maxWidth: 180 }}
                  >
                    {questionWords(mentionsAsText(prompt().question))}
                  </Text>
                  <If when={total() > 1}>
                    <Text
                      class="shrink-0 text-[11px] text-muted-foreground"
                      style={{ fontVariant: ["tabular-nums"] }}
                    >
                      {`${props.session.step() + 1}/${total()}`}
                    </Text>
                  </If>
                  <If when={card().attachments.length > 0}>
                    <View testID="question-attachment-count" class="shrink-0 flex-row items-center gap-0.5">
                      <Icon name="paperclip" size={12} tone="muted" />
                      <Text class="text-[11px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                        {String(card().attachments.length)}
                      </Text>
                    </View>
                  </If>
                  <If when={Boolean(props.hasQuestionDraft)}>
                    <View
                      style={{ borderCurve: "continuous" }}
                      class="shrink-0 rounded-full bg-foreground/[0.08] px-1.5 py-0.5"
                    >
                      <Text class="text-[10px] font-medium text-muted-foreground">{t("question.draftTag")}</Text>
                    </View>
                  </If>
                  <If when={queuedCount() > 0}>
                    <View
                      testID="question-queue-count"
                      accessibilityLabel={queuedLabel()}
                      class="h-4 min-w-[18px] shrink-0 items-center justify-center rounded-full bg-foreground/[0.08] px-1"
                    >
                      <Text class="text-[10px] font-medium text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                        {`+${queuedCount()}`}
                      </Text>
                    </View>
                  </If>
                  <KeyCaps keys={["Tab"]} />
                  <Icon name="chevron-up" size={12} tone="muted" />
                </Button>
              </FloatingSurface>
            </View>
          }
        >
        <FloatingSurface
          preset="question"
          testID="question-panel"
          class="w-full px-2 pb-1.5 pt-2"
        >
      <If when={props.live && open()}>
        <PanelKeys
          session={props.session}
          typing={isTyping()}
          shortcutTargetKind={props.shortcutTargetKind ?? "conversation"}
          onAnswer={submitCard}
          onReturnToOptions={returnToOptions}
        />
      </If>
      <View class="h-8 flex-row items-center gap-2 px-2">
        <Icon name={approval() ? "shield" : "help"} size={16} tone="fg" />
        <If
          when={showWorkerChip()}
          else={
            <Text
              testID="question-heading"
              class="min-w-0 flex-1 text-[13px] text-muted-foreground"
              style={{ numberOfLines: 1 }}
            >
              {plainHeading()}
            </Text>
          }
        >
          {(worker) => (
            <View testID="question-heading" class="min-w-0 flex-1 flex-row items-center gap-1">
              <If when={headingParts().prefix.length > 0}>
                <Text
                  class="shrink-0 text-[13px] text-muted-foreground"
                  style={{ numberOfLines: 1 }}
                >
                  {headingParts().prefix}
                </Text>
              </If>
              <View class="min-w-0 shrink">
                <SentMention
                  testID="question-open-task"
                  maxWidth={280}
                  mention={{ kind: "todo", id: worker().todoId, label: worker().title }}
                  todos={allTodos()}
                />
              </View>
              <If when={headingParts().suffix.length > 0}>
                <Text
                  class="shrink-0 text-[13px] text-muted-foreground"
                  style={{ numberOfLines: 1 }}
                >
                  {headingParts().suffix}
                </Text>
              </If>
            </View>
          )}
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
          <If when={props.session.skippedStep(props.session.step())}>
            <Tag testID="question-step-skipped" label={t("question.skippedBadge")} />
          </If>
          <PagerButton testID="question-prev" icon="chevron-left" label={t("question.prev")} disabled={props.session.step() === 0} onPress={() => props.session.goTo(props.session.step() - 1)} />
          <Text testID="question-step" class="text-[12px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
            {`${props.session.step() + 1} / ${total()}`}
          </Text>
          <PagerButton testID="question-next" icon="chevron-right" label={t("question.next")} disabled={props.session.step() === total() - 1} onPress={() => props.session.goTo(props.session.step() + 1)} />
        </If>
        <Button
          testID="question-collapse"
          accessibilityLabel={t("question.collapse")}
          onPress={toggleCollapse}
          class="h-6 shrink-0 flex-row items-center gap-1 rounded-full pl-2 pr-1.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
        >
          <Text class="text-[11px] font-medium text-muted-foreground" style={{ numberOfLines: 1 }}>
            {props.chatHasDraft
              ? `${t("question.switchToChat")} · ${t("question.draftTag")}`
              : t("question.switchToChat")}
          </Text>
          <KeyCaps keys={["Tab"]} />
          <Icon name="chevron-down" size={12} tone="muted" />
        </Button>
      </View>
      <Reveal open={open()}>
        <AppScroll testID="question-body-scroll" fadeEdges style={{ maxHeight: 200 }}>
        <View testID="question-text" class="px-2 pb-2 pt-1.5">
          <FindableText
            plain={questionWords(prompt().question)}
            attachments={promptAttachmentPool()}
            trailingAttachments={trailingAttachments()}
            class="text-[14px] leading-[23px] text-foreground"
          />
        </View>
        </AppScroll>
        <If when={page()}>
          {(file) => (
            <View testID="question-page" class="w-full px-2 pb-2.5">
              <PageBlock
                file={file()}
                maxHeight={PAGE_HEIGHT}
                scrollable
                onOpen={() => void enlargeQuestionPage(card().requestId, file())}
              />
            </View>
          )}
        </If>
        <AppScroll testID="question-notes-scroll" fadeEdges style={{ maxHeight: 200 }}>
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
        <AppScroll testID="question-options-scroll" fadeEdges style={{ maxHeight: 220 }}>
        <View class="pt-0.5">
        <Each of={prompt().options} key={(o) => o.label}>
          {(option, index) => {
            const isPicked = () =>
              prompt().multiSelect
                ? props.session.checked().includes(option().label)
                : props.session.pickedOption() === index();
            const isVisuallyActive = () =>
              isPicked() ||
              isOptionVisuallyHighlighted({
                multiSelect: Boolean(prompt().multiSelect),
                typing: isTyping(),
                composerFocused: isInputFocused(),
                highlightedIndex: props.session.highlighted(),
                optionIndex: index(),
              });
            return (
              <Button
                testID={`question-option-${index() + 1}`}
                accessibilityLabel={option().label}
                selected={isVisuallyActive()}
                onPress={() => {
                  props.session.pick(index());
                  if (prompt().multiSelect) props.onActivateQuestionMode?.();
                }}
                style={{ borderCurve: "continuous" }}
                class={`min-h-8 flex-row items-center gap-2.5 rounded-[10px] px-2 py-1.5 active:bg-foreground/[0.14] ${
                  isVisuallyActive() ? FILL.selected : FILL.idle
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
                <If when={!prompt().multiSelect && props.session.pickedOption() === index()}>
                  <View
                    testID={`question-option-picked-${index() + 1}`}
                    class="h-5 shrink-0 flex-row items-center gap-1 rounded-full bg-foreground/[0.08] px-2"
                  >
                    <Icon name="check" size={12} tone="fg" />
                    <Text class="text-[11px] font-medium text-foreground">{t("question.selectedBadge")}</Text>
                  </View>
                </If>
              </Button>
            );
          }}
        </Each>
        </View>
        </AppScroll>
      </Reveal>
    </FloatingSurface>
        </If>
    </View>
    </SmoothDockSwitch>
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
      disabled={evalReadOnly() || !props.session || props.session.busy()}
      keyed={!evalReadOnly() && !props.typing}
      onPick={(index) => props.session?.pick(answers()[index]?.index ?? 0)}
    />
  );
}

const SETTLE_FADE_MS = 100;

function receiptStatusLabel(card: QuestionCard): string {
  if (card.status === "answered") return t("question.answeredBadge");
  if (card.status === "pending") return t("question.pending");
  if (isSupersededByDiscussion(card)) return t("question.supersededByDiscussion");
  return card.replaced ? t("question.replaced") : t("question.skippedBadge");
}

function receiptOriginInfo(card: QuestionCard) {
  const todo = linkedTodoOfCard(card, allTodos());
  if (card.origin?.kind === "worker") {
    return {
      label: withLatinSpaces(card.origin.title),
      todo,
    };
  }
  if (todo) {
    return {
      label: withLatinSpaces(todo.title),
      todo,
    };
  }
  return { label: "", todo: null };
}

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
  const trailingFor = (idx: number) => {
    const key = `${props.card.requestId}:${idx}`;
    const base = questionAttachmentsForPrompt(props.card, idx);
    const shared =
      idx === 0 && props.card.questions.length > 1 && questionHasPerQuestionAttachments(props.card)
        ? questionUnboundCardAttachments(props.card)
        : [];
    const seen = new Set(base.map((a) => a.attachmentId));
    const combined = shared.length === 0 ? base : [...base, ...shared.filter((a) => !seen.has(a.attachmentId))];
    return trailingQuestionAttachmentsOf(
      combined,
      expandedFor() === key,
      () => expandedFor.set(key),
    );
  };
  const poolFor = (own?: readonly QuestionAttachment[]) => {
    if (!own || own.length === 0) return props.card.attachments;
    const seen = new Set(own.map((a) => a.attachmentId));
    return [...own, ...props.card.attachments.filter((a) => !seen.has(a.attachmentId))];
  };
  const origin = () => receiptOriginInfo(props.card);
  return (
    <If
      when={settled()}
      else={
        <View class="w-full gap-2">
          <Each of={props.card.questions} key={(q) => q.question}>
            {(question, index) => (
              <View testID="suggested-question" class="min-w-0 shrink">
                <FindableText
                  findKey={`question-${props.card.requestId}-${index()}`}
                  plain={questionWords(question().question)}
                  attachments={poolFor(question().attachments)}
                  trailingAttachments={trailingFor(index())}
                  class="text-[14px] leading-[23px] font-medium text-foreground"
                />
              </View>
            )}
          </Each>
          <If when={asking()}>
            <View style={{ opacity: buttons.opacity, pointerEvents: settled() ? "none" : "auto" }}>
              <SuggestedAnswers card={props.card} session={props.session} typing={props.typing} />
            </View>
          </If>
        </View>
      }
    >
      <QuestionReceiptCard
        testID={`question-receipt-${props.card.requestId}`}
        toggleTestID={`question-receipt-toggle-${props.card.requestId}`}
        originLabel={origin().label}
        onOpenOrigin={origin().todo ? () => openTask(origin().todo!) : undefined}
        statusLabel={receiptStatusLabel(props.card)}
        answered={props.card.status === "answered"}
        pending={props.card.status === "pending"}
        items={props.card.questions.map((question, index) => {
          const ans = props.card.answers[index];
          const skipped = ans?.skipped === true;
          const answered = props.card.status === "answered" && !skipped;
          return {
            key: `${props.card.requestId}-${index}`,
            header: question.header,
            question: question.question,
            findKey: `question-${props.card.requestId}-${index}`,
            attachments: poolFor(question.attachments),
            trailingAttachments: trailingFor(index),
            choices: answered ? ans?.choices : undefined,
            answerText: answered ? (ans?.text ?? "") : skipped ? t("question.skippedBadge") : props.card.status === "pending" ? "" : outcomeOf(props.card, index),
            answerAttachments: answered ? ans?.attachments : undefined,
          };
        })}
      />
    </If>
  );
}

function outcomeOf(card: QuestionCard, index: number): string {
  if (card.status === "pending") return asksApproval(card.questions[index]!) ? t("approval.waiting") : t("question.pending");
  if (card.status === "answered") {
    const ans = card.answers[index];
    return ans?.skipped ? t("question.unanswered") : answerText(ans);
  }
  if (isSupersededByDiscussion(card)) return t("question.supersededByDiscussion");
  return card.replaced ? t("question.replaced") : t("question.unanswered");
}
