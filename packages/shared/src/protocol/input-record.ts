import { z } from 'zod';
import { QUESTION_CANCEL_FOLLOWUP_PREFIX } from './markers.js';

export const inputOriginSchema = z.object({
  kind: z.enum(['user', 'notification', 'automation']),
  source: z.string().min(1).max(64).optional(),
});

export type InputOrigin = z.infer<typeof inputOriginSchema>;

export const SYSTEM_INPUT = {
  worktreeBoundary: { kind: 'automation', source: 'worktree-boundary' },
  quotaResumed: { kind: 'automation', source: 'quota-resumed' },
  quotaSwitched: { kind: 'automation', source: 'quota-switched' },
  mainCatchUp: { kind: 'automation', source: 'main-catch-up' },
} as const satisfies Record<string, InputOrigin>;

export function isQuotaContinueOrigin(origin: InputOrigin | null | undefined): boolean {
  if (origin?.kind !== 'automation') return false;
  return (
    origin.source === SYSTEM_INPUT.quotaResumed.source ||
    origin.source === SYSTEM_INPUT.quotaSwitched.source
  );
}

export type SystemInputSource =
  (typeof SYSTEM_INPUT)[keyof typeof SYSTEM_INPUT]['source'] | 'ship' | 'main-catch-up' | 'other';

const KNOWN_SOURCES: ReadonlySet<string> = new Set(
  Object.values(SYSTEM_INPUT).map((origin) => origin.source),
);

const SHIP_CLIENT_MESSAGE_PREFIX = 'ship-';
const SCHEDULE_CLIENT_MESSAGE_PREFIX = 'schedule-';
const MAIN_CATCH_UP_CLIENT_MESSAGE_PREFIX = 'main-catch-up-';

export function shipClientMessageId(shipId: string): string {
  return `${SHIP_CLIENT_MESSAGE_PREFIX}${shipId}`;
}

export function mainCatchUpClientMessageId(baseSha: string, shipId: string): string {
  return `${MAIN_CATCH_UP_CLIENT_MESSAGE_PREFIX}${baseSha}-${shipId}`;
}

export function isMainCatchUpClientMessageId(clientMessageId: string): boolean {
  return clientMessageId.startsWith(MAIN_CATCH_UP_CLIENT_MESSAGE_PREFIX);
}

export type InputSender = 'owner' | 'coordinator' | 'system';

const COORDINATOR_SOURCES: ReadonlySet<string> = new Set([
  'coordinator',
  'synthetic',
  'message_task',
  'steer_task',
  'ship',
]);
const COORDINATOR_MESSAGE_PREFIXES = [
  'steer-followup-',
  'message_task-',
  'steer_task-',
  SHIP_CLIENT_MESSAGE_PREFIX,
] as const;
const SENDER_OF_PLAIN_ORIGIN: Readonly<Record<string, InputSender>> = {
  user: 'owner',
  owner: 'owner',
  coordinator: 'coordinator',
  synthetic: 'coordinator',
  automation: 'system',
  notification: 'system',
  system: 'system',
};

/** Who wrote a `user` record: the owner, the Coordinator, or Cairn itself. Undefined when the record does not say. */
export function inputSenderOf(payload: unknown): InputSender | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const { origin, clientMessageId } = payload as { origin?: unknown; clientMessageId?: unknown };
  const messageId = typeof clientMessageId === 'string' ? clientMessageId : '';
  if (isMainCatchUpClientMessageId(messageId)) return 'system';
  if (messageId.startsWith(QUESTION_CANCEL_FOLLOWUP_PREFIX)) return 'system';
  if (typeof origin === 'string') {
    const sender = SENDER_OF_PLAIN_ORIGIN[origin.trim()];
    if (sender !== undefined) return sender;
  }
  const parsed = inputOriginSchema.safeParse(origin);
  if (parsed.success) {
    if (parsed.data.kind !== 'user') return 'system';
    return COORDINATOR_SOURCES.has(parsed.data.source ?? '') ? 'coordinator' : 'owner';
  }
  if (COORDINATOR_MESSAGE_PREFIXES.some((prefix) => messageId.startsWith(prefix))) {
    return 'coordinator';
  }
  return messageId.startsWith(SCHEDULE_CLIENT_MESSAGE_PREFIX) ? 'system' : undefined;
}

export function systemInputSourceOf(payload: unknown): SystemInputSource | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const origin = inputOriginSchema.safeParse((payload as { origin?: unknown }).origin);
  if (origin.success) {
    if (origin.data.kind === 'user') return null;
    const source = origin.data.source;
    return source !== undefined && KNOWN_SOURCES.has(source)
      ? (source as SystemInputSource)
      : 'other';
  }
  const clientMessageId = (payload as { clientMessageId?: unknown }).clientMessageId;
  if (typeof clientMessageId !== 'string') return null;
  if (clientMessageId.startsWith(SHIP_CLIENT_MESSAGE_PREFIX)) return 'ship';
  return isMainCatchUpClientMessageId(clientMessageId) ? 'main-catch-up' : null;
}

function inputField(payload: unknown, key: string): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const value = (payload as Record<string, unknown>)[key];
  const text = typeof value === 'string' ? value.trim() : '';
  return text === '' ? null : text;
}

/**
 * Decides, record by record in stream order, whether a `user` record repeats an input already shown: the runtime's
 * `user_message` echo of a sent request, or the runtime's own request for a message the server recorded first under
 * its client message id (「合并」's instruction).
 */
export function inputRepeatFilter(): (payload: unknown) => boolean {
  const awaitingEcho = new Map<string, number>();
  const awaitingRuntime = new Map<string, number>();
  const take = (counts: Map<string, number>, text: string | null) => {
    const count = text === null ? 0 : (counts.get(text) ?? 0);
    if (text === null || count === 0) return false;
    counts.set(text, count - 1);
    return true;
  };
  const add = (counts: Map<string, number>, text: string) =>
    counts.set(text, (counts.get(text) ?? 0) + 1);
  return (payload) => {
    const echoed =
      inputField(payload, 'event') === 'user_message' ? inputField(payload, 'input') : null;
    if (take(awaitingEcho, echoed) || take(awaitingRuntime, echoed)) return true;
    const sent = inputField(payload, 'control') === null ? null : inputField(payload, 'input');
    if (sent !== null) {
      add(awaitingEcho, sent);
      if (take(awaitingRuntime, sent)) return true;
    }
    const recorded =
      inputField(payload, 'clientMessageId') === null ? null : inputField(payload, 'text');
    if (recorded !== null) add(awaitingRuntime, recorded);
    return false;
  };
}
