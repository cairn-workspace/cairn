export interface CutOffTurnStep {
  readonly tool: string;
  readonly input: string;
  readonly result: 'done' | 'failed' | 'unknown';
}

/** Sent to the next account when quota ended a turn that had already started working. */
export function formatContinuedTurnPrompt(input: {
  readonly request: string;
  readonly steps: readonly CutOffTurnStep[];
  readonly omitted: number;
}): string {
  const steps =
    input.steps.length === 0
      ? ''
      : [
          '',
          'Steps it already took, oldest first:',
          ...(input.omitted > 0 ? [`- (${input.omitted} earlier steps, all finished)`] : []),
          ...input.steps.map(
            (step) => `- ${step.tool}${step.input === '' ? '' : ` ${step.input}`}: ${step.result}`,
          ),
          'Do not repeat a step marked done. Before you run a step marked unknown again, check whether it took effect.',
        ].join('\n');
  return `[Continue this turn]
Your run of this turn stopped halfway because its account ran out of quota. Go on from where it stopped. What it already told the user is in the conversation above; do not say it again.${steps}

[Request]
${input.request}`;
}

/** Added to a failed message that the owner retries after newer messages were handled. */
export const LATE_RETRY_NOTE =
  '[Late retry] The message above was cut off before it was finished, and newer messages were handled after it. Check the conversation and its tasks for what has been done since. Finish only what is still missing, and do not repeat a step that is already done. When nothing is missing, say so in one sentence.';
