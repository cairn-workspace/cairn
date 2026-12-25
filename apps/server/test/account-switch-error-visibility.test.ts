import { afterEach, describe, expect, it, vi } from 'vitest';
import { chiefMessage } from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { writeCoordinatorQuotaExhaustedNotice } from '../src/services/providers/account-switch-effects.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of disposables.splice(0)) await dispose();
});

describe('account-switch-effects error visibility (#6365)', () => {
  it('warns on malformed system message JSON during quota-exhausted dedupe', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = await bootServer();
    disposables.push(() => s.dispose());

    const chief = ensureChief({ db: s.db, user: s.user, hub: s.hub }, s.team.id);
    const thread = coordinatorThreadRow({ db: s.db, user: s.user, hub: s.hub }, chief);
    const now = nowMs();

    s.db
      .insert(chiefMessage)
      .values({
        id: newRecordId(),
        threadId: thread.id,
        role: 'system',
        content: '{corrupted-json',
        createdAt: now - 1_000,
      })
      .run();

    const wrote = writeCoordinatorQuotaExhaustedNotice(
      { db: s.db, hub: s.hub, user: s.user },
      {
        teamId: s.team.id,
        vendor: 'claude',
        pausedTasks: 1,
        recap: {
          windowHours: 24,
          consumerCount: 0,
          totalTokens: 0,
          accounts: [],
          topConsumers: [],
        },
        now,
      },
    );

    expect(wrote).toBe(true);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).toContain('account-switch');
  });
});
