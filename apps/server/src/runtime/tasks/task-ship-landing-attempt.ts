import type { TaskShip } from '@cairn/shared';
import type { OarStreamStore } from '../oar/oar-stream-store.js';
import type { LastLandingAttempt } from '../oar/oar-stream-store-types.js';

export function sanitizeLandingMessage(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    out += code < 32 || code === 127 ? ' ' : raw[i];
  }
  const normalized = out.replace(/\s+/g, ' ').trim();
  return normalized === '' ? null : normalized.slice(0, 1000);
}

export function recordLastLandingAttempt(
  store: Pick<OarStreamStore, 'readSessionMetadata' | 'writeSessionMetadata'>,
  sessionId: string,
  attempt: LastLandingAttempt,
): void {
  const existing = store.readSessionMetadata(sessionId);
  store.writeSessionMetadata(sessionId, {
    ...(existing ?? {}),
    lastLandingAttempt: {
      ...attempt,
      message: sanitizeLandingMessage(attempt.message),
    },
  });
}

export function buildSettledLandingAttempt(input: {
  finalShip: TaskShip;
  isDisposedStop: boolean;
  targetBranch?: string | null | undefined;
  at: number;
}): LastLandingAttempt {
  const { finalShip, isDisposedStop, targetBranch, at } = input;
  const outcome: LastLandingAttempt['outcome'] =
    finalShip.state === 'shipped' ? 'succeeded' : isDisposedStop ? 'cancelled' : 'failed';
  return {
    step: 'ship_turn',
    outcome,
    errorCode: finalShip.reasonCode ?? (isDisposedStop ? 'ship_turn_stopped' : null),
    message: sanitizeLandingMessage(finalShip.reason ?? finalShip.detail),
    at,
    targetBranch: finalShip.target ?? targetBranch ?? null,
    commitSha: finalShip.headSha ?? null,
    prUrl: finalShip.prUrl ?? null,
  };
}
