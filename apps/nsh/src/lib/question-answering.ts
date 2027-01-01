import { answerFor, needsListedChoice, type QuestionAnswer, type QuestionPrompt } from "./pending-question";

export interface StepAnswering {
  readonly draft: string;
  readonly checked: readonly string[];
  readonly highlighted: number;
  readonly picked: number | null;
  readonly answer: QuestionAnswer | undefined;
}

export interface Answering {
  readonly step: number;
  readonly steps: readonly StepAnswering[];
  readonly reviseLabel: string | null;
}

const EMPTY_STEP: StepAnswering = { draft: "", checked: [], highlighted: 0, picked: null, answer: undefined };

export const NOTHING_ANSWERED: Answering = { step: 0, steps: [], reviseLabel: null };

export function fitted(state: Answering, total: number): Answering {
  const step = Math.max(0, Math.min(state.step, total - 1));
  if (state.steps.length === total && state.step === step) return state;
  return { ...state, step, steps: Array.from({ length: total }, (_, i) => state.steps[i] ?? EMPTY_STEP) };
}

export const currentStep = (state: Answering): StepAnswering => state.steps[state.step] ?? EMPTY_STEP;

function patchStep(state: Answering, patch: Partial<StepAnswering>): Answering {
  return { ...state, steps: state.steps.map((step, i) => (i === state.step ? { ...step, ...patch } : step)) };
}

export function typed(state: Answering, prompt: QuestionPrompt, text: string): Answering {
  return patchStep(state, { draft: text, ...(text.trim() && !prompt.multiSelect ? { picked: null } : {}) });
}

export function moved(state: Answering, prompt: QuestionPrompt, by: number): Answering {
  const count = prompt.options.length;
  return count === 0 ? state : patchStep(state, { highlighted: (currentStep(state).highlighted + by + count) % count });
}

export const highlightedAt = (state: Answering, index: number): Answering => patchStep(state, { highlighted: index });

export const chosen = (state: Answering, index: number): Answering =>
  patchStep(state, { draft: "", highlighted: index, picked: index });

export function toggled(state: Answering, prompt: QuestionPrompt, index: number): Answering {
  const label = prompt.options[index]?.label;
  if (label === undefined) return state;
  const { checked } = currentStep(state);
  return patchStep(state, {
    highlighted: index,
    checked: checked.includes(label) ? checked.filter((c) => c !== label) : [...checked, label],
  });
}

export const revising = (state: Answering, label: string | null): Answering => ({ ...state, reviseLabel: label });

export function wentTo(state: Answering, prompts: readonly QuestionPrompt[], to: number): Answering {
  if (prompts.length === 0) return state;
  const step = Math.max(0, Math.min(prompts.length - 1, to));
  const prompt = prompts[step]!;
  const { checked, highlighted, picked, answer } = state.steps[step] ?? EMPTY_STEP;
  const earlier = answer?.choices ?? [];
  const answeredAt = Math.max(0, prompt.options.findIndex((o) => earlier.includes(o.label)));
  return patchStep(
    { ...state, step },
    {
      checked: !prompt.multiSelect ? [] : checked.length > 0 ? checked : earlier,
      highlighted: picked ?? (earlier.length > 0 ? answeredAt : highlighted),
    },
  );
}

export function answered(state: Answering, prompt: QuestionPrompt, answer: QuestionAnswer, text: string): Answering {
  if (prompt.multiSelect) return patchStep(state, { answer, draft: text, picked: null });
  const at = answer.choices?.length === 1 ? prompt.options.findIndex((o) => o.label === answer.choices![0]) : -1;
  return patchStep(state, { answer, draft: text, ...(at >= 0 ? { picked: at, highlighted: at } : { picked: null }) });
}

export const skipped = (state: Answering, prompt: QuestionPrompt): Answering =>
  patchStep(state, { draft: "", checked: [], picked: null, answer: { header: prompt.header, skipped: true } });

export function nextOpenStep(state: Answering): number | null {
  const total = state.steps.length;
  for (let offset = 1; offset <= total; offset += 1) {
    const at = (state.step + offset) % total;
    if (state.steps[at]!.answer === undefined) return at;
  }
  return null;
}

export function answerNow(
  state: Answering,
  prompt: QuestionPrompt,
  text: string,
  attachments?: readonly string[],
): QuestionAnswer | "needs-choice" | null {
  const { checked, highlighted } = currentStep(state);
  const answer = answerFor(prompt, { typed: text, checked, highlighted, attachments });
  if (answer) return answer;
  return (text.trim() || (attachments?.length ?? 0) > 0) && needsListedChoice(prompt) ? "needs-choice" : null;
}

export function finalAnswers(
  state: Answering,
  prompts: readonly QuestionPrompt[],
  attachmentsByStep: readonly (readonly string[])[],
): QuestionAnswer[] {
  return state.steps.flatMap(({ answer, draft, checked, highlighted }, i) => {
    if (!answer) return [];
    const attachments = attachmentsByStep[i] ?? [];
    if (answer.skipped || attachments.length === 0) return [answer];
    return [answerFor(prompts[i]!, { typed: draft, checked, highlighted, attachments }) ?? answer];
  });
}
