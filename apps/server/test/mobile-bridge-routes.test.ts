import { describe, expect, test } from 'vitest';
import { bootServer, req } from './helpers.js';

describe('mobile bridge HTTP and SSE routes (#7227)', () => {
  test('opens session, enforces human/agent control lock contention, streams frames over SSE, and closes cleanly', async () => {
    const s = bootServer();

    const openRes = await req(s.app, 'POST', '/api/mobile/sessions', {
      machineId: 'machine-mac-1',
      deviceId: 'UDID-IOS-1',
      deviceKind: 'ios-simulator',
    });
    expect(openRes.status).toBe(201);
    const opened = (await openRes.json()) as {
      sessionId: string;
      deviceId: string;
      backend: string;
      lock: { holder: string };
    };
    expect(opened.deviceId).toBe('UDID-IOS-1');
    expect(opened.lock.holder).toBeNull();

    const listRes = await req(s.app, 'GET', '/api/mobile/sessions');
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { sessions: Array<{ sessionId: string }> };
    expect(listed.sessions.some((item) => item.sessionId === opened.sessionId)).toBe(true);

    const agentAcquire = await req(
      s.app,
      'POST',
      `/api/mobile/sessions/${opened.sessionId}/control`,
      { holder: 'agent', holderId: 'worker-1' },
    );
    expect(agentAcquire.status).toBe(200);

    const humanConflict = await req(
      s.app,
      'POST',
      `/api/mobile/sessions/${opened.sessionId}/control`,
      { holder: 'human', holderId: 'owner-1', forceTakeover: false },
    );
    expect(humanConflict.status).toBe(409);

    const humanTakeover = await req(
      s.app,
      'POST',
      `/api/mobile/sessions/${opened.sessionId}/control`,
      { holder: 'human', holderId: 'owner-1', forceTakeover: true },
    );
    expect(humanTakeover.status).toBe(200);
    const takeoverBody = (await humanTakeover.json()) as {
      ok: boolean;
      state: { holder: string; holderId: string | null };
    };
    expect(takeoverBody.ok).toBe(true);
    expect(takeoverBody.state.holder).toBe('human');

    const ac = new AbortController();
    const streamRes = await s.app.request(
      `/api/mobile/sessions/${opened.sessionId}/stream?holder=human&holderId=owner-1`,
      { signal: ac.signal },
    );
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('content-type')).toContain('text/event-stream');

    const pushRes = await req(s.app, 'POST', `/api/mobile/sessions/${opened.sessionId}/frames`, {
      sessionId: opened.sessionId,
      seq: 1,
      codec: 'jpeg',
      width: 390,
      height: 844,
      timestampMs: Date.now(),
      keyframe: true,
      dataBase64: Buffer.from('fake-jpeg').toString('base64'),
    });
    expect(pushRes.status).toBe(202);

    const reader = streamRes.body?.getReader();
    expect(reader).toBeDefined();
    const first = await reader?.read();
    const text = new TextDecoder().decode(first?.value);
    expect(text).toContain('event: frame');
    expect(text).toContain('"seq":1');

    ac.abort();
    await reader?.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, 20));

    const afterAbort = await req(s.app, 'GET', `/api/mobile/sessions/${opened.sessionId}`);
    expect(afterAbort.status).toBe(200);
    const afterAbortBody = (await afterAbort.json()) as { lock: { holder: string } };
    expect(afterAbortBody.lock.holder).toBeNull();

    const delRes = await req(s.app, 'DELETE', `/api/mobile/sessions/${opened.sessionId}`);
    expect(delRes.status).toBe(204);
    const goneRes = await req(s.app, 'GET', `/api/mobile/sessions/${opened.sessionId}`);
    expect(goneRes.status).toBe(404);
  });
  test('forwards input commands while enforcing control lock ownership', async () => {
    const s = bootServer();
    const openRes = await req(s.app, 'POST', '/api/mobile/sessions', {
      machineId: 'm-1',
      deviceId: 'udid-2',
      deviceKind: 'ios-simulator',
    });
    const opened = (await openRes.json()) as { sessionId: string };

    const acqRes = await req(s.app, 'POST', `/api/mobile/sessions/${opened.sessionId}/control`, {
      holder: 'human',
      holderId: 'owner-1',
    });
    expect(acqRes.status).toBe(200);

    const okInput = await req(s.app, 'POST', `/api/mobile/sessions/${opened.sessionId}/input`, {
      holder: 'human',
      holderId: 'owner-1',
      command: { kind: 'tap', x: 0.5, y: 0.25 },
    });
    expect(okInput.status).toBe(200);
    const okBody = (await okInput.json()) as { ok: boolean };
    expect(okBody.ok).toBe(true);

    const conflictInput = await req(
      s.app,
      'POST',
      `/api/mobile/sessions/${opened.sessionId}/input`,
      {
        holder: 'agent',
        holderId: 'agent-1',
        command: { kind: 'home' },
      },
    );
    expect(conflictInput.status).toBe(409);
    const conflictBody = (await conflictInput.json()) as { ok: boolean; reason: string };
    expect(conflictBody.ok).toBe(false);
    expect(conflictBody.reason).toBe('control_conflict');
  });
});
