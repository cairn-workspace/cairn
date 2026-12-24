import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefMessage, project, session, todo } from '../src/db/schema.js';
import { OAR_QUOTA_CONTROL_PREFIX } from '../src/services/providers/quota-classifier.js';
import { applyOarQuotaWait, sweepQuotaWaitSteps } from '../src/services/providers/quota-wait.js';
import { bootServer, req } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const d of disposables.splice(0)) d();
});

function controlState(s: ReturnType<typeof bootServer>, sid: string): string | null {
  const row = s.db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(eq(chiefMessage.id, OAR_QUOTA_CONTROL_PREFIX + sid))
    .get();
  if (!row || typeof row.content !== 'string') return null;
  const p = JSON.parse(row.content) as { state?: unknown };
  return typeof p.state === 'string' ? p.state : null;
}

function seed(
  s: ReturnType<typeof bootServer>,
  pid: string,
  tid: string,
  sid: string,
  seq: number,
  now: number,
) {
  s.db.insert(project).values({ id: pid, teamId: s.team.id, name: pid }).run();
  s.db
    .insert(todo)
    .values({
      id: tid,
      teamId: s.team.id,
      projectId: pid,
      title: tid,
      phase: 'building',
      phaseAt: now,
      seqNum: seq,
      latestBuildId: sid,
    })
    .run();
  s.db
    .insert(session)
    .values({
      id: sid,
      teamId: s.team.id,
      projectId: pid,
      kind: 'worker',
      runtime: 'codex',
      status: 'rate_limited',
      runEpoch: 1,
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

describe('project archive cancels pending quota-wait (#5977)', () => {
  test('POST /api/projects/:id/archive cancels quota-wait only for archived project', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const now = Date.now();
    seed(s, 'p-arch', 't-arch', 's-arch', 1, now);
    seed(s, 'p-keep', 't-keep', 's-keep', 2, now);
    for (const sid of ['s-arch', 's-keep']) {
      expect(
        applyOarQuotaWait(
          { db: s.db, user: s.user, hub: s.hub, convHub: s.convHub },
          {
            sessionId: sid,
            teamId: s.team.id,
            resetsAt: now + 60_000,
            block: {
              kind: 'quota',
              providerId: 'codex',
              label: 'Codex',
              reason: 'limit',
              retryAfterMs: 60_000,
            },
          },
        ),
      ).not.toBeNull();
    }
    expect((await req(s.app, 'POST', '/api/projects/p-arch/archive')).status).toBe(200);
    expect(controlState(s, 's-arch')).toBe('cancelled');
    expect(controlState(s, 's-keep')).toBe('waiting');
  });

  test('sweepQuotaWaitSteps cancels archived project wait and applyOarQuotaWait refuses archived projects', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const now = Date.now();
    seed(s, 'p-sw', 't-sw', 's-sw', 1, now);
    applyOarQuotaWait(
      { db: s.db, user: s.user, hub: s.hub, convHub: s.convHub },
      {
        sessionId: 's-sw',
        teamId: s.team.id,
        resetsAt: now - 1000,
        block: {
          kind: 'quota',
          providerId: 'codex',
          label: 'Codex',
          reason: 'limit',
          retryAfterMs: 0,
        },
      },
    );
    s.db.update(project).set({ archivedAt: now }).where(eq(project.id, 'p-sw')).run();
    expect(
      await sweepQuotaWaitSteps(
        { db: s.db, user: s.user, hub: s.hub, convHub: s.convHub },
        now + 5000,
      ),
    ).toBe(0);
    expect(controlState(s, 's-sw')).toBe('cancelled');
    expect(
      applyOarQuotaWait(
        { db: s.db, user: s.user, hub: s.hub, convHub: s.convHub },
        {
          sessionId: 's-sw',
          teamId: s.team.id,
          resetsAt: now + 60_000,
          block: {
            kind: 'quota',
            providerId: 'codex',
            label: 'Codex',
            reason: 'late',
            retryAfterMs: 60_000,
          },
        },
      ),
    ).toBeNull();
  });
});
