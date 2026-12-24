import { utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACP_CATALOG_TTL_MS,
  AcpAgentCatalog,
  type AcpAgentCatalogEntry,
  type AcpAgentConfig,
  AcpAgentUnknownError,
  AcpConfigError,
  type AcpRuntimeSession,
  AcpSessionDisposedError,
  AcpSessionRuntime,
  type AcpStreamRecordPart,
  AcpTurnConflictError,
  acpConfigVersion,
  loadAcpConfig,
  probeAcpAgent,
} from '@cairn/oar-runtime/acp';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';

const FAKE_AGENT_FIXTURE = fileURLToPath(new URL('./acp-fake-agent.mjs', import.meta.url));

function fakeAgent(id: string, scenario: string): AcpAgentConfig {
  return {
    id,
    name: `Fake ACP ${id}`,
    command: process.execPath,
    args: [FAKE_AGENT_FIXTURE],
    env: { FAKE_ACP_SCENARIO: scenario },
  };
}

function payloadOf(part: AcpStreamRecordPart): Record<string, unknown> {
  return (part.payload ?? {}) as Record<string, unknown>;
}

function collector(): {
  parts: AcpStreamRecordPart[];
  onRecord: (part: AcpStreamRecordPart) => void;
} {
  const parts: AcpStreamRecordPart[] = [];
  return { parts, onRecord: (part) => parts.push(part) };
}

function expectAvailable(
  entry: AcpAgentCatalogEntry | undefined,
): asserts entry is Extract<AcpAgentCatalogEntry, { status: 'available' }> {
  if (entry === undefined || entry.status !== 'available') {
    throw new Error(`expected an available catalog entry, got: ${JSON.stringify(entry)}`);
  }
}

async function expectProcessGone(pid: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let gone = false;
    try {
      process.kill(pid, 0);
    } catch (error) {
      gone = (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
    if (gone) return;
    if (Date.now() > deadline) {
      throw new Error(`agent process ${pid} is still alive after dispose`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('acp agent config', () => {
  test('a missing config file is an empty registry; malformed config refuses instead of dropping entries', () => {
    const dir = makeTestTempDir('acp-config');
    try {
      const path = join(dir, 'acp.json');
      expect(loadAcpConfig(path)).toEqual({ agents: [] });
      writeFileSync(path, 'not json at all');
      expect(() => loadAcpConfig(path)).toThrow(AcpConfigError);
      writeFileSync(
        path,
        JSON.stringify({ agents: [{ id: 'broken', name: 'Broken', args: ['x'] }] }),
      );
      expect(() => loadAcpConfig(path)).toThrow(AcpConfigError);
      writeFileSync(
        path,
        JSON.stringify({
          agents: [
            { id: 'dup', name: 'One', command: 'echo' },
            { id: 'dup', name: 'Two', command: 'echo' },
          ],
        }),
      );
      expect(() => loadAcpConfig(path)).toThrow(AcpConfigError);
      writeFileSync(path, JSON.stringify({ agents: [{ id: 'ok', name: 'OK', command: 'echo' }] }));
      expect(loadAcpConfig(path)).toEqual({
        agents: [{ id: 'ok', name: 'OK', command: 'echo' }],
      });
    } finally {
      releaseTestTempDir(dir);
    }
  });

  test('the config version token tracks file changes for cache invalidation', () => {
    const dir = makeTestTempDir('acp-config-version');
    try {
      const path = join(dir, 'acp.json');
      expect(acpConfigVersion(path)).toBeNull();
      writeFileSync(path, JSON.stringify({ agents: [] }));
      const before = acpConfigVersion(path);
      expect(before).not.toBeNull();
      utimesSync(path, new Date(0), new Date(0));
      expect(acpConfigVersion(path)).not.toBe(before);
    } finally {
      releaseTestTempDir(dir);
    }
  });
});

describe('acp agent catalog', () => {
  test('probe results are cached within the TTL and re-probed after expiry and config change', async () => {
    const dir = makeTestTempDir('acp-catalog');
    try {
      const configPath = join(dir, 'acp.json');
      writeFileSync(configPath, JSON.stringify({ agents: [] }));
      const agent = fakeAgent('cache-probe', 'default');
      let probes = 0;
      let nowMs = 1_000_000;
      const catalog = new AcpAgentCatalog({
        probe: async (probed) => {
          probes += 1;
          return probeAcpAgent(probed, { cwd: dir, now: () => nowMs });
        },
        now: () => nowMs,
        configVersion: () => acpConfigVersion(configPath),
      });
      const first = await catalog.get(agent, dir);
      expectAvailable(first);
      expect(probes).toBe(1);
      const second = await catalog.get(agent, dir);
      expect(probes).toBe(1);
      expect(second.probedAt).toBe(first.probedAt);
      nowMs += ACP_CATALOG_TTL_MS + 1;
      const third = await catalog.get(agent, dir);
      expect(probes).toBe(2);
      expect(third.probedAt).toBe(nowMs);
      writeFileSync(configPath, JSON.stringify({ agents: [agent] }));
      const fourth = await catalog.get(agent, dir);
      expect(probes).toBe(3);
      expectAvailable(fourth);
      catalog.invalidate();
      expect(catalog.cached()).toEqual([]);
    } finally {
      releaseTestTempDir(dir);
    }
  });

  test('the catalog discovers models and modes honestly from the fake agent', async () => {
    const dir = makeTestTempDir('acp-catalog-discovery');
    try {
      const runtime = new AcpSessionRuntime({
        agents: [fakeAgent('discovery', 'default')],
        probeCwd: dir,
      });
      const snapshot = await runtime.catalog();
      expect(snapshot.agents).toHaveLength(1);
      const entry = snapshot.agents[0];
      expectAvailable(entry);
      expect(entry.agentInfo).toEqual({ name: 'fake-acp', version: '0.1.0' });
      expect(entry.protocolVersion).toBe(1);
      expect(entry.modes?.currentModeId).toBe('build');
      expect(entry.modes?.availableModes.map((mode) => mode.id)).toEqual(['build', 'plan']);
      const model = entry.configOptions.find((option) => option.id === 'model');
      expect(model?.type).toBe('select');
      expect(model?.category).toBe('model');
      expect(model?.currentValue).toBe('fake-large');
      expect(model?.choices.map((choice) => choice.id)).toEqual(['fake-large', 'fake-small']);
    } finally {
      releaseTestTempDir(dir);
    }
  });
});

describe('acp session runtime', () => {
  test('open -> prompt streams text/thought/tool/usage/approval records -> turn ends; dispose leaves no orphan process', async () => {
    const dir = makeTestTempDir('acp-session');
    const cwd = dir;
    try {
      const { parts, onRecord } = collector();
      const runtime = new AcpSessionRuntime({ agents: [fakeAgent('turn', 'default')] });
      const session = await runtime.openSession({
        agentId: 'turn',
        cwd,
        events: { onRecord },
      });
      expect(session.agentId).toBe('turn');
      expect(session.sessionId).toMatch(/^fake-session-\d+$/);
      expect(session.agentPid).toBeDefined();
      const opened = parts.find(
        (part) => part.kind === 'lifecycle' && payloadOf(part).event === 'opened',
      );
      expect(opened).toBeDefined();
      expect(payloadOf(opened!).agentPid).toBe(session.agentPid);

      const turn = await session.prompt('Inspect the repository');
      expect(turn).toEqual({ status: 'completed', stopReason: 'end_turn' });

      const kinds: string[] = parts.map((part) => part.kind);
      expect(kinds).toContain('assistant');
      expect(kinds).toContain('thinking');
      const toolStages = parts
        .filter((part) => part.kind === 'tool')
        .map((part) => payloadOf(part).stage);
      expect(toolStages).toEqual(['started', 'ended']);
      const usage = parts.find((part) => part.kind === 'usage');
      expect(usage).toBeDefined();
      expect(payloadOf(usage!)).toMatchObject({ event: 'usage_update', used: 512, size: 200000 });
      const approval = parts.find((part) => part.kind === 'approval');
      expect(approval).toBeDefined();
      expect(payloadOf(approval!)).toMatchObject({
        source: 'acp',
        event: 'request_permission',
        policy: 'allow_once',
        answered: true,
        toolCallId: 'tool-2',
      });
      expect(payloadOf(approval!).outcome).toEqual({
        outcome: 'selected',
        optionId: 'allow-once',
        kind: 'allow_once',
      });
      // the agent confirms the adapter's auto-answer reached it through the stream
      const permissionEcho = parts.find(
        (part) => part.kind === 'assistant' && payloadOf(part).text === 'permission:allow-once',
      );
      expect(permissionEcho).toBeDefined();
      const turnEnded = parts.find(
        (part) => part.kind === 'lifecycle' && payloadOf(part).event === 'turn_ended',
      );
      expect(turnEnded).toBeDefined();
      expect(payloadOf(turnEnded!)).toMatchObject({
        outcome: 'completed',
        stopReason: 'end_turn',
      });
      // streaming order: text before thought before tool before usage before approval
      const firstOf = (kind: string) => kinds.indexOf(kind);
      const order = ['assistant', 'thinking', 'tool', 'usage', 'approval'].map(firstOf);
      expect(order).toEqual([...order].sort((a, b) => a - b));

      await session.dispose();
      await expectProcessGone(session.agentPid!);
      // a second dispose is a no-op, not an error
      await session.dispose();
    } finally {
      releaseTestTempDir(dir);
    }
  });

  test('abort cancels the in-flight turn with stopReason cancelled', async () => {
    const dir = makeTestTempDir('acp-abort');
    try {
      const { parts, onRecord } = collector();
      const runtime = new AcpSessionRuntime({ agents: [fakeAgent('hang', 'hang')] });
      const session = await runtime.openSession({
        agentId: 'hang',
        cwd: dir,
        events: { onRecord },
      });
      const turnPromise = session.prompt('Do a lot of work');
      await waitFor(() => parts.some((part) => part.kind === 'assistant'));
      await session.abort();
      const turn = await turnPromise;
      expect(turn).toEqual({ status: 'aborted', stopReason: 'cancelled' });
      expect(
        parts.some(
          (part) => part.kind === 'lifecycle' && payloadOf(part).event === 'abort_requested',
        ),
      ).toBe(true);
      const turnEnded = parts.find(
        (part) => part.kind === 'lifecycle' && payloadOf(part).event === 'turn_ended',
      );
      expect(payloadOf(turnEnded!)).toMatchObject({ outcome: 'aborted', stopReason: 'cancelled' });
      // aborting an idle session is an honest no-op
      await session.abort();
      await session.dispose();
    } finally {
      releaseTestTempDir(dir);
    }
  });

  test('unsupported client ops are answered with typed rejections and recorded honestly', async () => {
    const dir = makeTestTempDir('acp-unsupported');
    try {
      const cases = [
        {
          scenario: 'fs-write',
          method: 'fs/write_text_file',
          expectedCode: -32601,
          label: 'unsupported-fs-write',
        },
        {
          scenario: 'ask-user',
          method: 'ask_user',
          expectedCode: -32000,
          label: 'ask-user-rejected',
        },
      ] as const;
      for (const testCase of cases) {
        const { parts, onRecord } = collector();
        const runtime = new AcpSessionRuntime({
          agents: [fakeAgent('unsupported', testCase.scenario)],
        });
        const session = await runtime.openSession({
          agentId: 'unsupported',
          cwd: dir,
          events: { onRecord },
        });
        const turn = await session.prompt('go');
        expect(turn.status).toBe('completed');
        if (testCase.method === 'ask_user') {
          const question = parts.find((part) => part.kind === 'question');
          expect(question).toBeDefined();
          expect(payloadOf(question!)).toMatchObject({
            event: 'ask_user',
            method: 'ask_user',
            text: 'Which database should I use?',
          });
        } else {
          const unsupported = parts.find(
            (part) =>
              part.kind === 'error' &&
              payloadOf(part).event === 'unsupported_client_method' &&
              payloadOf(part).method === testCase.method,
          );
          expect(unsupported).toBeDefined();
          expect(payloadOf(unsupported!).code).toBe(testCase.expectedCode);
        }
        const echo = parts.find(
          (part) =>
            part.kind === 'assistant' &&
            payloadOf(part).text === `${testCase.label}:${testCase.expectedCode}`,
        );
        expect(echo).toBeDefined();
        await session.dispose();
      }
    } finally {
      releaseTestTempDir(dir);
    }
  });

  test('disposed sessions and concurrent turns are typed rejections', async () => {
    const dir = makeTestTempDir('acp-preconditions');
    try {
      const { onRecord } = collector();
      const runtime = new AcpSessionRuntime({ agents: [fakeAgent('hang', 'hang')] });
      const session = await runtime.openSession({
        agentId: 'hang',
        cwd: dir,
        events: { onRecord },
      });
      const turnPromise = session.prompt('first');
      await expect(session.prompt('second')).rejects.toThrow(AcpTurnConflictError);
      await session.abort();
      expect((await turnPromise).status).toBe('aborted');
      const liveSession: AcpRuntimeSession = session;
      await liveSession.dispose();
      await expect(liveSession.prompt('again')).rejects.toThrow(AcpSessionDisposedError);
      await expect(liveSession.abort()).rejects.toThrow(AcpSessionDisposedError);
      await expect(
        runtime.openSession({ agentId: 'ghost', cwd: dir, events: { onRecord } }),
      ).rejects.toThrow(AcpAgentUnknownError);
    } finally {
      releaseTestTempDir(dir);
    }
  });

  test('an agent that dies mid-turn fails the turn instead of hanging', async () => {
    const dir = makeTestTempDir('acp-exit');
    try {
      const { parts, onRecord } = collector();
      const runtime = new AcpSessionRuntime({
        agents: [fakeAgent('dies', 'hang')],
      });
      const session = await runtime.openSession({
        agentId: 'dies',
        cwd: dir,
        events: { onRecord },
      });
      const turnPromise = session.prompt('work');
      await waitFor(() => parts.some((part) => part.kind === 'assistant'));
      process.kill(session.agentPid!, 'SIGKILL');
      const turn = await turnPromise;
      expect(turn.status).toBe('failed');
      expect(
        parts.some((part) => part.kind === 'error' && payloadOf(part).event === 'agent_exited'),
      ).toBe(true);
      await session.dispose();
    } finally {
      releaseTestTempDir(dir);
    }
  });

  test('a broken agent command yields an unavailable catalog entry, not a throw', async () => {
    const dir = makeTestTempDir('acp-broken');
    try {
      const broken: AcpAgentConfig = {
        id: 'broken',
        name: 'Broken Agent',
        command: '/nonexistent/acp-agent-binary',
      };
      const entry = await probeAcpAgent(broken, { cwd: dir, timeoutMs: 3000 });
      expect(entry.status).toBe('unavailable');
      if (entry.status === 'unavailable') {
        expect(entry.agentId).toBe('broken');
        expect(entry.error.length).toBeGreaterThan(0);
      }
    } finally {
      releaseTestTempDir(dir);
    }
  });
});
