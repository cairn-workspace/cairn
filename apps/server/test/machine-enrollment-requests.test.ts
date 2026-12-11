import { describe, expect, test } from 'vitest';
import { bootServer, type TestServer } from './helpers.js';

function call(s: TestServer, method: string, path: string, body?: unknown) {
  return Promise.resolve(
    s.app.request(path, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  );
}

async function start(s: TestServer, name: string) {
  const res = await call(s, 'POST', '/api/machine/enroll/start', { name });
  expect(res.status).toBe(200);
  return (await res.json()) as { enrollId: string; code: string; pollSecret: string };
}

describe('pending runner join requests', () => {
  test('the owner lists pending requests; rejected and approved ones disappear', async () => {
    const s = bootServer();
    const a = await start(s, 'laptop-a');
    const b = await start(s, 'laptop-b');
    const c = await start(s, 'laptop-c');
    const list = await call(s, 'GET', `/api/teams/${s.team.id}/machine-enrollments`);
    expect(list.status).toBe(200);
    const { enrollments } = (await list.json()) as {
      enrollments: { enrollId: string; name: string; code: string; expiresAt: number }[];
    };
    expect(enrollments.map((e) => e.name)).toEqual(['laptop-a', 'laptop-b', 'laptop-c']);
    expect(enrollments[0]?.code).toBe(a.code);

    const rejected = await call(
      s,
      'POST',
      `/api/teams/${s.team.id}/machine-enrollments/${b.enrollId}/reject`,
    );
    expect(rejected.status).toBe(204);
    const approved = await call(s, 'POST', '/api/machine/enroll/confirm', {
      enrollId: c.enrollId,
    });
    expect(approved.status).toBe(200);

    const after = (await (
      await call(s, 'GET', `/api/teams/${s.team.id}/machine-enrollments`)
    ).json()) as { enrollments: { enrollId: string }[] };
    expect(after.enrollments.map((e) => e.enrollId)).toEqual([a.enrollId]);

    const poll = await call(s, 'POST', '/api/machine/enroll/poll', {
      enrollId: b.enrollId,
      pollSecret: b.pollSecret,
    });
    expect(await poll.json()).toEqual({ status: 'rejected' });
    const confirmRejected = await call(s, 'POST', '/api/machine/enroll/confirm', {
      enrollId: b.enrollId,
    });
    expect(confirmRejected.status).toBe(409);
  });

  test('creating, approving and rejecting publish a team event', async () => {
    const s = bootServer();
    const events: unknown[] = [];
    s.hub.subscribe(
      s.team.id,
      {
        send: async (payload) => {
          events.push(payload);
        },
      },
      s.user.id,
    );
    const a = await start(s, 'laptop-a');
    const b = await start(s, 'laptop-b');
    await call(s, 'POST', `/api/teams/${s.team.id}/machine-enrollments/${a.enrollId}/reject`);
    await call(s, 'POST', '/api/machine/enroll/confirm', { enrollId: b.enrollId });
    const enrollmentEvents = events.filter(
      (e) => (e as { type?: string }).type === 'machine_enrollments',
    );
    expect(enrollmentEvents.length).toBeGreaterThanOrEqual(4);
  });

  test('an unknown request cannot be rejected', async () => {
    const s = bootServer();
    const res = await call(s, 'POST', `/api/teams/${s.team.id}/machine-enrollments/nope/reject`);
    expect(res.status).toBe(404);
  });
});
