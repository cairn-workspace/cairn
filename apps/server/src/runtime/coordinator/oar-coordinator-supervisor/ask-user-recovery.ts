import type { Db } from '../../../db/client.js';
import {
  formatResumedAskUserPrompt,
  hotHoldAnsweredCoordinatorCardsForStep,
} from '../settled-worker-decisions.js';

export interface AskUserProgressTracker {
  reset(): void;
  onToolStarted(toolName: string): void;
  onToolEnded(toolName: string, sealedCount: number, assistantLen: number): void;
  hasPostAskUserProgress(sealedCount: number, assistantText: string): boolean;
}

export function createAskUserProgressTracker(): AskUserProgressTracker {
  let askUserEnded = false;
  let sawPostAskUserTool = false;
  let sealedAtAskUserEnd = 0;
  let assistantLenAtAskUserEnd = 0;
  return {
    reset() {
      askUserEnded = false;
      sawPostAskUserTool = false;
      sealedAtAskUserEnd = 0;
      assistantLenAtAskUserEnd = 0;
    },
    onToolStarted(toolName: string) {
      if (askUserEnded && toolName !== 'ask_user') sawPostAskUserTool = true;
    },
    onToolEnded(toolName: string, sealedCount: number, assistantLen: number) {
      if (toolName !== 'ask_user') return;
      askUserEnded = true;
      sawPostAskUserTool = false;
      sealedAtAskUserEnd = sealedCount;
      assistantLenAtAskUserEnd = assistantLen;
    },
    hasPostAskUserProgress(sealedCount: number, assistantText: string) {
      return (
        !askUserEnded ||
        sawPostAskUserTool ||
        sealedCount > sealedAtAskUserEnd ||
        assistantText.slice(assistantLenAtAskUserEnd).trim() !== ''
      );
    },
  };
}

export function resolveHotHoldRecoveryPrompt(
  db: Db,
  threadId: string,
  stepId: string | undefined,
  tracker: AskUserProgressTracker,
  sealedCount: number,
  assistantText: string,
): string | null {
  if (stepId === undefined || tracker.hasPostAskUserProgress(sealedCount, assistantText)) {
    return null;
  }
  const cards = hotHoldAnsweredCoordinatorCardsForStep(db, threadId, stepId);
  return cards.length > 0 ? formatResumedAskUserPrompt(cards) : null;
}
