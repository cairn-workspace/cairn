import { z } from 'zod';

export const inputOriginSchema = z.object({
  kind: z.enum(['user', 'notification', 'automation']),
  source: z.string().min(1).max(64).optional(),
});

export type InputOrigin = z.infer<typeof inputOriginSchema>;

export const SYSTEM_INPUT = {
  worktreeBoundary: { kind: 'automation', source: 'worktree-boundary' },
  quotaResumed: { kind: 'automation', source: 'quota-resumed' },
  quotaSwitched: { kind: 'automation', source: 'quota-switched' },
} as const satisfies Record<string, InputOrigin>;

export type SystemInputSource =
  | (typeof SYSTEM_INPUT)[keyof typeof SYSTEM_INPUT]['source']
  | 'ship'
  | 'other';

const KNOWN_SOURCES: ReadonlySet<string> = new Set(
  Object.values(SYSTEM_INPUT).map((origin) => origin.source),
);

const SHIP_CLIENT_MESSAGE_PREFIX = 'ship-';

export function shipClientMessageId(shipId: string): string {
  return `${SHIP_CLIENT_MESSAGE_PREFIX}${shipId}`;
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
  return typeof clientMessageId === 'string' &&
    clientMessageId.startsWith(SHIP_CLIENT_MESSAGE_PREFIX)
    ? 'ship'
    : null;
}
