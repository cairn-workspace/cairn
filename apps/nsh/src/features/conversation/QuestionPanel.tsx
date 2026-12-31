import { cleanup, createMotion, effect, keymap, signal, Text, untracked, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import type { CairnTodo } from "../../api/types";
import { mentionsAsText } from "../../lib/mentions";
import {
  answerFor,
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
  questionUnboundCardAttachments,
  quickAnswersOf,
  reviseOptionOf,
  splitTaskHeading,
} from "../../lib/pending-question";
import { takeQuestionAttachmentsForScope } from "../../lib/question-answer-attachments";
import {
  activeTodos,
  answerQuestion,
  dismissQuestion,
  mediaViewer,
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
import { QuestionReceiptCard } from "./QuestionReceipt";
import { CardActionPill } from "../../ui/action-card";
import { SheetButton } from "../../ui/settings-parts";
import { ReplyChips } from "../../ui/reply-chips";
import { Reveal, SmoothDockSwitch } from "../../ui/reveal";
import { FILL, glassOverPage, HOVER_FADE, OPTION_ROW } from "../../ui/surface-tokens";
import { withLatinSpaces } from "../../lib/task-standing";
import {
  isOptionVisuallyHighlighted,
  resolveActiveShortcutTarget,
  type WindowShortcutTarget,
} from "../../lib/window-shortcuts";

interface StoredQuestionSession {
  step: number;
  drafts: string[];
  answers: (QuestionAnswer | undefined)[];
  checkedByStep: string[][];
  highlightedByStep: number[];
  pickedOptionByStep: (number | null)[];
  reviseLabel: string | null;
}

const questionSessionStore = new Map<string, StoredQuestionSession>();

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

function resizeArray<T>(arr: T[], length: number, fill: () => T): T[] {
  const next = arr.slice(0, length);
  while (next.length < length) next.push(fill());
  return next;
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
  const totalInit = initial.questions.length;
  const sendAnswers = deliver ?? ((answers: readonly QuestionAnswer[]) => answerQuestion(readCard().requestId, answers));
  const sendCancel = cancel ?? (() => dismissQuestion(readCard().requestId));

  const saved = initial.status === "pending" ? questionSessionStore.get(requestId) : undefined;
  const state: StoredQuestionSession = saved
    ? {
        step: Math.max(0, Math.min(saved.step, Math.max(0, totalInit - 1))),
        drafts: resizeArray(saved.drafts, totalInit, () => ""),
        answers: resizeArray(saved.answers, totalInit, () => undefined),
        checkedByStep: resizeArray(saved.checkedByStep.map((row) => [...row]), totalInit, () => []),
        highlightedByStep: resizeArray(saved.highlightedByStep, totalInit, () => 0),
        pickedOptionByStep: resizeArray(saved.pickedOptionByStep, totalInit, () => null),
        reviseLabel: saved.reviseLabel,
      }
    : {
        step: 0,
        drafts: Array.from({ length: totalInit }, () => ""),
        answers: Array.from({ length: totalInit }, () => undefined),
        checkedByStep: Array.from({ length: totalInit }, () => []),
        highlightedByStep: Array.from({ length: totalInit }, () => 0),
        pickedOptionByStep: Array.from({ length: totalInit }, () => null),
        reviseLabel: null,
      };
  if (initial.status !== "pending") questionSessionStore.delete(requestId);

  const ensureCapacity = (total: number) => {
    state.drafts = resizeArray(state.drafts, total, () => "");
    state.answers = resizeArray(state.answers, total, () => undefined);
    state.checkedByStep = resizeArray(state.checkedByStep, total, () => []);
    state.highlightedByStep = resizeArray(state.highlightedByStep, total, () => 0);
    state.pickedOptionByStep = resizeArray(state.pickedOptionByStep, total, () => null);
  };
  const persistState = () => {
    if (readCard().status === "pending") {
      questionSessionStore.set(requestId, state);
    }
  };
  const clearAllPersisted = () => {
    const total = readCard().questions.length;
    questionSessionStore.delete(requestId);
    clearCollapsedQuestion(requestId);
    if (!hooks?.takeAttachments) clearStepAttachmentScopes(requestId, total);
  };

  const step = signal(state.step);
  const busy = signal(false);
  const collapsed = () => isQuestionCollapsed(readCard().requestId);
  const setCollapsed = (next: boolean) => setQuestionCollapsed(readCard().requestId, next);
  const draft = signal(state.drafts[state.step] ?? "");
  const highlighted = signal(state.highlightedByStep[state.step] ?? 0);
  const checked = signal<readonly string[]>(state.checkedByStep[state.step] ?? []);
  const pickedOption = signal<number | null>(state.pickedOptionByStep[state.step] ?? null);
  const answersTick = signal(0);
  const reviseLabel = signal<string | null>(state.reviseLabel);

  const currentIdx = () => Math.min(step(), Math.max(0, readCard().questions.length - 1));
  const prompt = () => readCard().questions[currentIdx()]!;
  const canDismiss = () => !needsListedChoice(prompt());

  const saveCurrentStep = () => {
    const total = readCard().questions.length;
    ensureCapacity(total);
    const idx = Math.min(step(), Math.max(0, total - 1));
    state.step = idx;
    state.drafts[idx] = untracked(draft);
    state.checkedByStep[idx] = [...untracked(checked)];
    state.highlightedByStep[idx] = untracked(highlighted);
    state.pickedOptionByStep[idx] = untracked(pickedOption);
    state.reviseLabel = untracked(reviseLabel);
    persistState();
  };

  const goTo = (next: number, opts?: { skipSave?: boolean }) => {
    const questions = readCard().questions;
    const total = questions.length;
    if (total === 0) return;
    if (!opts?.skipSave) saveCurrentStep();
    const to = Math.max(0, Math.min(total - 1, next));
    const targetPrompt = questions[to]!;
    const earlierChoices = state.answers[to]?.choices ?? [];
    const savedChecked = state.checkedByStep[to] ?? [];
    const savedDraft = state.drafts[to] ?? "";
    const restoredPicked = state.pickedOptionByStep[to] ?? null;
    const restoredHighlight =
      restoredPicked !== null
        ? restoredPicked
        : earlierChoices.length > 0
          ? Math.max(0, targetPrompt.options.findIndex((o) => earlierChoices.includes(o.label)))
          : (state.highlightedByStep[to] ?? 0);
    state.step = to;
    step.set(to);
    draft.set(savedDraft);
    checked.set(targetPrompt.multiSelect ? (savedChecked.length > 0 ? [...savedChecked] : [...earlierChoices]) : []);
    highlighted.set(restoredHighlight);
    pickedOption.set(restoredPicked);
    persistState();
  };

  const readStepAttachments = (idx: number): { ok: true; tokens: string[]; clear: () => void } | { ok: false } => {
    if (hooks?.takeAttachments) return hooks.takeAttachments();
    return takeQuestionAttachmentsForScope(askAttachmentScope(readCard().requestId, idx));
  };

  const collectAllStepAttachments = (total: number): { ok: true; tokensByStep: string[][] } | { ok: false } => {
    if (hooks?.takeAttachments) return { ok: true, tokensByStep: [] };
    const tokensByStep: string[][] = [];
    for (let i = 0; i < total; i += 1) {
      const checkedStep = takeQuestionAttachmentsForScope(askAttachmentScope(readCard().requestId, i));
      if (!checkedStep.ok) return { ok: false };
      tokensByStep.push(checkedStep.tokens);
    }
    return { ok: true, tokensByStep };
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
        reviseLabel.set(null);
      });
  };
  const startRevise = (label: string) => {
    reviseLabel.set(label);
    state.reviseLabel = label;
    persistState();
    hooks?.onStartRevise?.(label);
  };
  const cancelRevise = () => {
    reviseLabel.set(null);
    state.reviseLabel = null;
    persistState();
  };
  const submitPlainRevise = () => {
    const label = reviseLabel();
    if (!label || busy()) return;
    deliverAnswers([formatReviseFeedbackAnswer(prompt().header, label, "")]);
  };
  const submit = (typed?: string, attachments?: readonly string[]): boolean => {
    if (busy()) return false;
    const total = readCard().questions.length;
    ensureCapacity(total);
    const idx = Math.min(step(), Math.max(0, total - 1));
    const currentPrompt = readCard().questions[idx]!;
    const text = typed ?? draft();
    const taken = attachments === undefined ? readStepAttachments(idx) : undefined;
    if (taken && !taken.ok) return false;
    const attTokens = attachments ?? taken?.tokens;
    const revising = reviseLabel();
    if (revising !== null) {
      deliverAnswers([formatReviseFeedbackAnswer(currentPrompt.header, revising, text, attTokens)], taken?.clear);
      draft.set("");
      state.drafts[idx] = "";
      return true;
    }
    const answer = answerFor(currentPrompt, {
      typed: text,
      checked: checked(),
      highlighted: highlighted(),
      attachments: attTokens,
    });
    if (!answer) {
      if ((text.trim() || (attTokens?.length ?? 0) > 0) && needsListedChoice(currentPrompt)) showToast(t("question.needsChoice"));
      return false;
    }
    state.answers[idx] = answer;
    state.drafts[idx] = text;
    draft.set(text);
    if (currentPrompt.multiSelect) {
      state.checkedByStep[idx] = [...checked()];
      state.pickedOptionByStep[idx] = null;
      pickedOption.set(null);
    } else {
      const matchedOptIdx =
        answer.choices?.length === 1
          ? currentPrompt.options.findIndex((o) => o.label === answer.choices![0])
          : -1;
      const nextPicked = matchedOptIdx >= 0 ? matchedOptIdx : null;
      state.pickedOptionByStep[idx] = nextPicked;
      pickedOption.set(nextPicked);
      if (nextPicked !== null) {
        state.highlightedByStep[idx] = nextPicked;
        highlighted.set(nextPicked);
      }
    }
    answersTick.update((v) => v + 1);
    persistState();
    const missing = state.answers.findIndex((a) => a === undefined);
    if (missing >= 0) {
      goTo(missing, { skipSave: true });
      return true;
    }
    if (!hooks?.takeAttachments && attachments === undefined) {
      const allSteps = collectAllStepAttachments(total);
      if (!allSteps.ok) return false;
      const finalAnswers = state.answers.map((ans, stepIndex) => {
        if (!ans) return ans;
        const stepAtts = allSteps.tokensByStep[stepIndex] ?? [];
        if (stepAtts.length === 0) return ans;
        const built = answerFor(readCard().questions[stepIndex]!, {
          typed: state.drafts[stepIndex] ?? "",
          checked: state.checkedByStep[stepIndex] ?? [],
          highlighted: state.highlightedByStep[stepIndex] ?? 0,
          attachments: stepAtts,
        });
        return built ?? ans;
      });
      deliverAnswers(finalAnswers as QuestionAnswer[]);
      return true;
    }
    deliverAnswers(state.answers as QuestionAnswer[], taken?.clear);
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
    setDraft: (next) => {
      draft.set(next);
      ensureCapacity(readCard().questions.length);
      state.drafts[currentIdx()] = next;
      if (next.trim().length > 0 && !prompt().multiSelect) {
        state.pickedOptionByStep[currentIdx()] = null;
        pickedOption.set(null);
      }
      persistState();
    },
    clearDraft: () => {
      draft.set("");
      ensureCapacity(readCard().questions.length);
      state.drafts[currentIdx()] = "";
      persistState();
    },
    highlighted,
    checked,
    pickedOption,
    answeredStep: (index: number) => {
      void answersTick();
      return state.answers[index] !== undefined;
    },
    reviseLabel,
    goTo,
    move: (by) => {
      const count = prompt().options.length;
      if (count > 0) {
        const nextIdx = (highlighted() + by + count) % count;
        highlighted.set(nextIdx);
        ensureCapacity(readCard().questions.length);
        state.highlightedByStep[currentIdx()] = nextIdx;
        persistState();
      }
    },
    pick: (index) => {
      const currentPrompt = prompt();
      const option = currentPrompt.options[index];
      if (!option || busy()) return;
      highlighted.set(index);
      ensureCapacity(readCard().questions.length);
      state.highlightedByStep[currentIdx()] = index;
      const reviseOpt = reviseOptionOf(readCard());
      if (reviseOpt && option.label === reviseOpt.label) {
        const currentDraft = draft().trim() || (hooks?.readDraft?.().trim() ?? "");
        const taken = readStepAttachments(currentIdx());
        if (taken && !taken.ok) return;
        const attTokens = taken?.tokens ?? [];
        if (currentDraft.length > 0 || attTokens.length > 0) {
          deliverAnswers([formatReviseFeedbackAnswer(currentPrompt.header, option.label, currentDraft, attTokens)], taken?.clear);
          draft.set("");
          state.drafts[currentIdx()] = "";
        } else {
          startRevise(option.label);
        }
        return;
      }
      if (!currentPrompt.multiSelect) {
        draft.set("");
        state.drafts[currentIdx()] = "";
        state.pickedOptionByStep[currentIdx()] = index;
        pickedOption.set(index);
        persistState();
        submit("");
        return;
      }
      const nextChecked = checked().includes(option.label)
        ? checked().filter((c) => c !== option.label)
        : [...checked(), option.label];
      checked.set(nextChecked);
      state.checkedByStep[currentIdx()] = [...nextChecked];
      persistState();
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
  overPage?: boolean;
  chatHasDraft?: boolean;
  hasQuestionDraft?: boolean;
  shortcutTargetKind?: WindowShortcutTarget["kind"];
  queuedCount?: number;
  onOpenTask?: (todo: CairnTodo) => void;
  onAnswer?: () => void;
  onReturnToOptions?: () => void;
  onActivateQuestionMode?: () => void;
  onToggleCollapse?: () => void;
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
  const trailingAttachments = () =>
    trailingQuestionAttachmentsOf(
      promptAttachmentList(),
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
  const linkedTodo = () => linkedTodoOfCard(card(), activeTodos());
  const originWorker = () => {
    const origin = card().origin;
    if (origin?.kind === "worker") return { todoId: origin.todoId, title: origin.title, todo: linkedTodo() };
    if (origin?.kind === "coordinator") return null;
    const task = linkedTodo();
    return task ? { todoId: task.id, title: task.title, todo: task } : null;
  };
  const clickableTask = () => (!props.inTaskView && props.onOpenTask ? linkedTodo() : null);
  const fusedTaskHeading = () => open() && Boolean(clickableTask()) && Boolean(originWorker());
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
    <SmoothDockSwitch stateKey={open()} class="w-full">
      <View
        class="w-full"
        onFileDrop={(e) => {
          if (open() && canAttach()) void uploadDroppedUris(e.uris, askScope());
        }}
      >
        <If
          when={open()}
          else={
            <View class="w-full items-end">
              <FloatingSurface
                preset="pill"
                testID="question-panel"
                style={props.overPage ? glassOverPage() : undefined}
                class="max-w-[380px]"
              >
                <Button
                  testID="question-collapse"
                  accessibilityLabel={t("question.expand")}
                  onPress={toggleCollapse}
                  class="h-8 flex-row items-center gap-1.5 rounded-full pl-2.5 pr-2 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
                >
                  <Icon name={approval() ? "shield" : card().merge ? "git-merge" : "help"} size={16} tone="fg" />
                  <Text
                    testID="question-heading"
                    class="min-w-0 shrink text-[12px] font-medium text-foreground"
                    style={{ numberOfLines: 1, maxWidth: 180 }}
                  >
                    {withLatinSpaces(mentionsAsText(prompt().question))}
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
          style={props.overPage ? glassOverPage() : undefined}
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
        <Icon name={approval() ? "shield" : card().merge ? "git-merge" : "help"} size={16} tone="fg" />
        <If when={!fusedTaskHeading()}>
          <If
            when={originWorker()}
            else={<Tag testID="question-origin-badge" label={t("question.originCoordinator")} />}
          >
            {(worker) => (
              <If
                when={!props.inTaskView && props.onOpenTask ? worker().todo : null}
                else={<Tag testID="question-origin-badge" label={t("question.originWorker", { task: withLatinSpaces(worker().title) })} />}
              >
                {(todoItem) => (
                  <Button
                    testID="question-origin-badge"
                    accessibilityLabel={t("question.openTaskNamed", { task: withLatinSpaces(worker().title) })}
                    onPress={() => props.onOpenTask?.(todoItem())}
                    class={`shrink-0 rounded-full bg-foreground/[0.06] px-2 py-0.5 ${FILL.idle} active:bg-foreground/[0.14]`}
                  >
                    <Text class="max-w-[160px] text-[11px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                      {t("question.originWorker", { task: withLatinSpaces(worker().title) })}
                    </Text>
                  </Button>
                )}
              </If>
            )}
          </If>
        </If>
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
                <If
                  when={originWorker()}
                  else={
                    <Text
                      class={`shrink-0 text-[13px] text-muted-foreground ${headingParts().prefixSpace ? "mr-1" : ""}`}
                      style={{ numberOfLines: 1 }}
                    >
                      {headingParts().prefix}
                    </Text>
                  }
                >
                  <Button
                    testID="question-origin-badge"
                    accessibilityLabel={t("question.openTaskNamed", { task: withLatinSpaces(task().title) })}
                    onPress={() => props.onOpenTask?.(task())}
                    style={{ cursor: "default" }}
                    class="shrink-0 active:opacity-70"
                  >
                    <Text
                      class={`shrink-0 text-[13px] text-muted-foreground ${headingParts().prefixSpace ? "mr-1" : ""}`}
                      style={{ numberOfLines: 1, cursor: "default" }}
                    >
                      {headingParts().prefix}
                    </Text>
                  </Button>
                </If>
              </If>
              <If when={headingParts().prefix.length === 0 && Boolean(originWorker())}>
                <Button
                  testID="question-origin-badge"
                  accessibilityLabel={t("question.openTaskNamed", { task: withLatinSpaces(task().title) })}
                  onPress={() => props.onOpenTask?.(task())}
                  style={{ cursor: "default" }}
                  class="mr-1.5 shrink-0 rounded-full bg-foreground/[0.06] px-2 py-0.5 active:opacity-70"
                >
                  <Text class="text-[11px] font-medium text-foreground" style={{ numberOfLines: 1, cursor: "default" }}>
                    {t("question.originWorker", { task: "" }).replace(/[：:\s]+$/, "")}
                  </Text>
                </Button>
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
            plain={withLatinSpaces(prompt().question)}
            attachments={promptAttachmentPool()}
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
      disabled={!props.session || props.session.busy()}
      keyed={!props.typing}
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
  const todo = linkedTodoOfCard(card, activeTodos());
  if (card.origin?.kind === "worker") {
    return {
      label: t("question.originWorker", { task: withLatinSpaces(card.origin.title) }),
      todo,
    };
  }
  if (todo) {
    return {
      label: t("question.originWorker", { task: withLatinSpaces(todo.title) }),
      todo,
    };
  }
  return { label: t("question.originCoordinator"), todo: null };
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
                  plain={withLatinSpaces(question().question)}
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
          const answered = props.card.status === "answered";
          return {
            key: `${props.card.requestId}-${index}`,
            header: question.header,
            question: question.question,
            findKey: `question-${props.card.requestId}-${index}`,
            attachments: poolFor(question.attachments),
            trailingAttachments: trailingFor(index),
            choices: answered ? ans?.choices : undefined,
            answerText: answered ? (ans?.text ?? "") : props.card.status === "pending" ? "" : outcomeOf(props.card, index),
            answerAttachments: answered ? ans?.attachments : undefined,
          };
        })}
      />
    </If>
  );
}

function outcomeOf(card: QuestionCard, index: number): string {
  if (card.status === "pending") return asksApproval(card.questions[index]!) ? t("approval.waiting") : t("question.pending");
  if (card.status === "answered") return answerText(card.answers[index]);
  if (isSupersededByDiscussion(card)) return t("question.supersededByDiscussion");
  return card.replaced ? t("question.replaced") : t("question.unanswered");
}
