import { cleanup, createMotion, effect, keymap, signal, Text, untracked, View } from "nsh";
import { Button } from "nsh/base";
import { answerFor, answerText, quickAnswersOf, type QuestionAnswer, type QuestionCard, needsListedChoice } from "../lib/pending-question";
import { answerQuestion, dismissQuestion, showToast } from "../store/app-store";
import { FloatingSurface } from "../ui/floating-primitives";
import { Icon } from "../ui/icons";
import { Spinner } from "../ui/loading";
import { KeyCap } from "../ui/key-cap";
import { CONTROL_FILL } from "../ui/primitives";
import { Reveal } from "../ui/reveal";
import { FILL, OPTION_ROW } from "../ui/surface-tokens";
import { withLatinSpaces } from "../lib/task-standing";

export interface QuestionSession {
  card: QuestionCard;
  step: () => number;
  busy: () => boolean;
  highlighted: () => number;
  checked: () => readonly string[];
  goTo: (step: number) => void;
  move: (by: number) => void;
  pick: (index: number) => void;
  submit: (typed: string) => boolean;
  dismiss: () => void;
}

export function createQuestionSession(card: QuestionCard): QuestionSession {
  const step = signal(0);
  const busy = signal(false);
  const highlighted = signal(0);
  const checked = signal<readonly string[]>([]);
  const answers: (QuestionAnswer | undefined)[] = card.questions.map(() => undefined);
  const prompt = () => card.questions[step()]!;
  const goTo = (next: number) => {
    const to = Math.max(0, Math.min(card.questions.length - 1, next));
    const earlier = answers[to]?.choices ?? [];
    const options = card.questions[to]!.options;
    step.set(to);
    checked.set(card.questions[to]!.multiSelect ? earlier : []);
    highlighted.set(Math.max(0, options.findIndex((o) => earlier.includes(o.label))));
  };
  const submit = (typed: string): boolean => {
    if (busy()) return false;
    const answer = answerFor(prompt(), { typed, checked: checked(), highlighted: highlighted() });
    if (!answer) {
      if (typed.trim() && needsListedChoice(prompt())) showToast("这个问题只能从上面选一项");
      return false;
    }
    answers[step()] = answer;
    const missing = answers.findIndex((a) => a === undefined);
    if (missing >= 0) {
      goTo(missing);
      return true;
    }
    busy.set(true);
    void answerQuestion(card.requestId, answers as QuestionAnswer[]).then(() => busy.set(false));
    return true;
  };
  return {
    card,
    step,
    busy,
    highlighted,
    checked,
    goTo,
    move: (by) => {
      const count = prompt().options.length;
      if (count > 0) highlighted.set((highlighted() + by + count) % count);
    },
    pick: (index) => {
      const option = prompt().options[index];
      if (!option || busy()) return;
      highlighted.set(index);
      if (!prompt().multiSelect) {
        submit("");
        return;
      }
      checked.set(checked().includes(option.label) ? checked().filter((c) => c !== option.label) : [...checked(), option.label]);
    },
    submit,
    dismiss: () => {
      if (busy()) return;
      busy.set(true);
      void dismissQuestion(card.requestId).then(() => busy.set(false));
    },
  };
}

function PanelKeys(props: { session: QuestionSession; typing: boolean }) {
  cleanup(keymap.bind({ escape: () => props.session.dismiss() }, { when: "always" }));
  return (
    <If when={!props.typing}>
      <OptionKeys session={props.session} />
    </If>
  );
}

function OptionKeys(props: { session: QuestionSession }) {
  cleanup(keymap.bind({ up: () => props.session.move(-1), down: () => props.session.move(1) }, { when: "always" }));
  return null;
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

export function QuestionPanel(props: { session: QuestionSession; typing: boolean; live: boolean }) {
  const open = signal(true);
  const card = () => props.session.card;
  const total = () => card().questions.length;
  const prompt = () => card().questions[props.session.step()]!;
  return (
    <FloatingSurface preset="question" testID="question-panel" class="w-full px-2 pb-2 pt-2.5">
      <If when={props.live}>
        <PanelKeys session={props.session} typing={props.typing} />
      </If>
      <View class="h-8 flex-row items-center gap-2 px-2">
        <Icon name="help" size={16} tone="fg" />
        <Text
          testID="question-heading"
          class={`min-w-0 flex-1 text-[13px] ${open() ? "text-muted-foreground" : "text-foreground"}`}
          style={{ numberOfLines: 1 }}
        >
          {open() ? "需要你回答" : withLatinSpaces(prompt().question)}
        </Text>
        <If when={total() > 1}>
          <PagerButton testID="question-prev" icon="chevron-left" label="上一个问题" disabled={props.session.step() === 0} onPress={() => props.session.goTo(props.session.step() - 1)} />
          <Text testID="question-step" class="text-[12px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
            {`${props.session.step() + 1} / ${total()}`}
          </Text>
          <PagerButton testID="question-next" icon="chevron-right" label="下一个问题" disabled={props.session.step() === total() - 1} onPress={() => props.session.goTo(props.session.step() + 1)} />
        </If>
        <PagerButton testID="question-collapse" icon={open() ? "chevron-down" : "chevron-up"} label={open() ? "收起问题" : "展开问题"} disabled={false} onPress={() => open.set(!open())} />
      </View>
      <Reveal open={open()}>
        <Text testID="question-text" class="px-2 pb-3 pt-2 text-[14px] leading-[23px] text-foreground">
          {withLatinSpaces(prompt().question)}
        </Text>
        <Each of={prompt().options} key={(o) => o.label}>
          {(option, index) => (
            <Button
              testID={`question-option-${index() + 1}`}
              accessibilityLabel={option().label}
              selected={prompt().multiSelect ? props.session.checked().includes(option().label) : props.session.highlighted() === index()}
              onPress={() => props.session.pick(index())}
              style={{ borderCurve: "continuous" }}
              class={`min-h-9 flex-row items-center gap-2.5 rounded-[10px] px-2 py-1.5 active:bg-foreground/[0.14] ${props.session.highlighted() === index() ? FILL.selected : FILL.idle}`}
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
                {withLatinSpaces([option().recommended ? "推荐" : "", option().description ?? ""].filter(Boolean).join(" · "))}
              </Text>
            </Button>
          )}
        </Each>
      </Reveal>
    </FloatingSurface>
  );
}

export function QuestionActions(props: { session: QuestionSession; onAnswer: () => void }) {
  const last = () => props.session.step() === props.session.card.questions.length - 1;
  return (
    <View class="shrink-0 flex-row items-center gap-1.5">
      <Button
        testID="question-dismiss"
        onPress={props.session.dismiss}
        disabled={props.session.busy()}
        class={`h-8 flex-row items-center gap-2 rounded-full pl-3 pr-1.5 ${FILL.idle} active:bg-foreground/[0.14]`}
      >
        <Text class="text-[13px] text-foreground">不回答</Text>
        <KeyCap label="Esc" />
      </Button>
      <Button
        testID="question-answer"
        onPress={props.onAnswer}
        disabled={props.session.busy()}
        class={`h-8 flex-row items-center gap-2 rounded-full pl-3.5 pr-1.5 ${CONTROL_FILL}`}
      >
        <Text class="text-[13px] font-medium text-foreground">{last() ? "回答" : "下一题"}</Text>
        <If when={props.session.busy()}>
          <Spinner size={14} />
        </If>
        <If when={!props.session.busy()}>
          <KeyCap label="↵" />
        </If>
      </Button>
    </View>
  );
}

function FirstAnswerKey(props: { onPick: () => void }) {
  cleanup(keymap.bind({ "mod+enter": props.onPick }, { when: "always" }));
  return null;
}

function SuggestedAnswers(props: { card: QuestionCard; session: QuestionSession | null; typing: boolean }) {
  const answers = () => quickAnswersOf(props.card) ?? [];
  const pick = (index: number) => props.session?.pick(index);
  return (
    <View testID="suggested-answers" role="group" accessibilityLabel="建议的回答" class="flex-row flex-wrap items-center gap-1.5">
      <If when={props.session && !props.typing}>
        <FirstAnswerKey onPick={() => pick(answers()[0]?.index ?? 0)} />
      </If>
      <Each of={answers()} key={(a) => a.label}>
        {(answer, place) => (
          <Button
            testID={`suggested-answer-${place() + 1}`}
            accessibilityLabel={answer().label}
            disabled={!props.session || props.session.busy()}
            onPress={() => pick(answer().index)}
            style={{ borderCurve: "continuous" }}
            class={`h-7 flex-row items-center gap-1.5 rounded-[8px] px-2 ${CONTROL_FILL}`}
          >
            <Text class="text-[13px] text-foreground">{withLatinSpaces(answer().label)}</Text>
            <If when={place() === 0}>
              <View class="-mr-0.5 flex-row gap-0.5">
                <KeyCap label="⌘" />
                <KeyCap label="↵" />
              </View>
            </If>
          </Button>
        )}
      </Each>
    </View>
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
  return (
    <View testID={settled() ? `question-receipt-${props.card.requestId}` : undefined} class="w-full gap-2">
      <Each of={props.card.questions} key={(q) => q.question}>
        {(question, index) => (
          <QuestionLine question={question().question} outcome={settled() ? outcomeOf(props.card, index()) : null} answered={props.card.status === "answered"} />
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
  if (card.status === "pending") return "等你回答";
  if (card.status === "answered") return answerText(card.answers[index]);
  return card.replaced ? "已换成新的确认" : "没有回答";
}

function QuestionLine(props: { question: string; outcome: string | null; answered: boolean }) {
  return (
    <View class="flex-row items-start gap-2">
      <Text
        testID="suggested-question"
        class={`min-w-0 shrink text-[14px] leading-[23px] ${props.outcome === null ? "font-medium text-foreground" : "text-muted-foreground"}`}
        style={{ transitionProperty: "color", transitionDuration: SETTLE_MS }}
      >
        {withLatinSpaces(props.question)}
      </Text>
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
      <Text class={`text-[14px] leading-[23px] ${props.answered ? "text-foreground" : "text-muted-foreground/70"}`}>{props.text}</Text>
    </View>
  );
}
