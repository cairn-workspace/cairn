import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OarRuntimeSession } from '@cairn/oar-runtime';
import { type MachineAccountEntry, RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { team as teamTable } from '../src/db/schema.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { TOOL_CALL_VOUCHES_MS } from '../src/runtime/coordinator/oar-coordinator-supervisor/tool-access-probe.js';
import { OarCoordinatorSupervisor } from '../src/runtime/coordinator/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

const acct = (id: string): MachineAccountEntry => ({
  id,
  label: id,
  state: 'signed-in',
  paused: false,
  hostLogin: true,
});

function setup(
  accounts: MachineAccountEntry[],
  onPrompt: (ctx: { sIdx: number; pIdx: number; emit: (events: unknown[]) => void }) => void,
) {
  const s = bootServer({ authToken: 'tok-tool-proof' });
  disposables.push(() => s.dispose());
  s.db
    .update(teamTable)
    .set({ automaticAccountSwitching: true })
    .where(eq(teamTable.id, s.team.id))
    .run();
  insertMachine(s, {
    name: 'local-runner',
    kind: 'local',
    capabilities: {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
      accounts: { antigravity: { activeAccountId: accounts[0]?.id ?? 'acct-a', accounts } },
    },
  });
  const root = mkdtempSync(join(tmpdir(), 'cairn-tool-proof-'));
  disposables.push(() => rmSync(root, { recursive: true, force: true }));
  const streamsDir = join(root, 'streams');
  mkdirSync(streamsDir, { recursive: true });
  const store = new OarStreamStore({ db: s.db, streamsDir });
  let sCount = 0;
  let seq = 0;
  const sessionPrompts: string[][] = [];

  const fakeRuntime = {
    async installation() {
      return { kind: 'available', version: '2.43.1' };
    },
    async session() {
      const sIdx = sCount++;
      const myPrompts: string[] = [];
      sessionPrompts.push(myPrompts);
      const listeners = new Set<(record: never) => void>();
      const emit = (events: unknown[]) => {
        const rec = {
          seq: seq++,
          receivedAt: Date.now(),
          sessionId: `native-proof-${sIdx}`,
          kind: 'frame',
          agentPath: [],
          frameType: 'assistant',
          body: { type: 'assistant', native: {}, events },
        };
        for (const fn of listeners) fn(rec as never);
      };
      const session: OarRuntimeSession = {
        id: `native-proof-${sIdx}`,
        async prompt(input: string) {
          const pIdx = myPrompts.length;
          myPrompts.push(input);
          setTimeout(() => onPrompt({ sIdx, pIdx, emit }), 5);
          return { kind: 'accepted' } as never;
        },
        async deliver() {
          throw new Error('unused');
        },
        rawEvents(listener: (record: never) => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async abort() {
          return { kind: 'accepted' } as never;
        },
        async dispose() {},
      };
      return session;
    },
  };
  const registry = createCoordinatorRuntimeRegistry({
    overrides: { antigravity: fakeRuntime as never, acp: fakeRuntime as never },
  });

  const supervisor = new OarCoordinatorSupervisor({
    db: s.db,
    store,
    streamsDir,
    attachmentsDir: join(root, 'attachments'),
    machineHub: s.machineHub,
    hub: s.hub,
    user: s.user,
    box: s.secretBox,
    registry,
    defaultRuntime: 'antigravity',
    defaultCwd: root,
  });
  disposables.push(() => supervisor.disposeAll());
  return { s, supervisor, sessionPrompts };
}

describe('Coordinator tool-call proof and standalone allowance detection (#9208)', () => {
  it('sets aside unproven account when probe fails, discards fake reply, and retries on next account', async () => {
    const { s, supervisor, sessionPrompts } = setup(
      [acct('acct-a'), acct('acct-b')],
      ({ sIdx, pIdx, emit }) => {
        if (sIdx === 0 && pIdx === 0) {
          emit([
            { kind: 'text_delta', text: '已派发任务' },
            { kind: 'turn_ended', outcome: { kind: 'completed' } },
          ]);
          return;
        }
        if (sIdx === 0 && pIdx === 1) {
          emit([
            { kind: 'text_delta', text: '无可用工具' },
            { kind: 'turn_ended', outcome: { kind: 'completed' } },
          ]);
          return;
        }
        emit([
          { kind: 'tool_call_started', callId: 'tc-1', tool: 'dispatch_task', input: {} },
          { kind: 'tool_call_ended', callId: 'tc-1', result: { ok: true }, isError: false },
          { kind: 'text_delta', text: 'Dispatched real task #42.' },
          { kind: 'turn_ended', outcome: { kind: 'completed' } },
        ]);
      },
    );
    const res = await supervisor.runTurn({
      teamId: s.team.id,
      threadId: 'thread-proof-switch',
      kind: 'user',
      prompt: 'Dispatch a task',
      runtime: 'antigravity',
      model: 'gemini-4-hydrogen',
    });
    expect(res.status).toBe('completed');
    expect(res.assistantText).toBe('Dispatched real task #42.');
    expect(sessionPrompts).toHaveLength(2);
    expect(sessionPrompts[0]).toHaveLength(2);
    expect(sessionPrompts[1]).toHaveLength(1);
  });

  it('discards unproven answer and fails with exhausted notice when no backup account exists', async () => {
    const { s, supervisor } = setup([acct('acct-only')], ({ emit }) => {
      emit([
        { kind: 'text_delta', text: '已派发任务' },
        { kind: 'turn_ended', outcome: { kind: 'completed' } },
      ]);
    });
    const res = await supervisor.runTurn({
      teamId: s.team.id,
      threadId: 'thread-proof-exhausted',
      kind: 'user',
      prompt: 'Dispatch a task',
      runtime: 'antigravity',
      model: 'gemini-4-hydrogen',
    });
    expect(res.status).toBe('failed');
    expect(res.assistantText).toBe('');
    expect(res.error ?? '').not.toBe('');
  });

  it('keeps text-only answer once probe proves tool access and skips probe on later turns', async () => {
    const { s, supervisor, sessionPrompts } = setup([acct('acct-a')], ({ pIdx, emit }) => {
      if (pIdx === 0) {
        emit([
          { kind: 'text_delta', text: 'Hello!' },
          { kind: 'turn_ended', outcome: { kind: 'completed' } },
        ]);
        return;
      }
      if (pIdx === 1) {
        emit([
          { kind: 'tool_call_started', callId: 'tc-p', tool: 'list_tasks', input: {} },
          { kind: 'tool_call_ended', callId: 'tc-p', result: { ok: true }, isError: false },
          { kind: 'text_delta', text: 'OK' },
          { kind: 'turn_ended', outcome: { kind: 'completed' } },
        ]);
        return;
      }
      emit([
        { kind: 'text_delta', text: 'Second plain reply.' },
        { kind: 'turn_ended', outcome: { kind: 'completed' } },
      ]);
    });
    const first = await supervisor.runTurn({
      teamId: s.team.id,
      threadId: 'thread-proof-ok',
      kind: 'user',
      prompt: 'Hi',
      runtime: 'antigravity',
      model: 'gemini-4-hydrogen',
    });
    expect(first.status).toBe('completed');
    expect(first.assistantText).toBe('Hello!');
    expect(sessionPrompts[0]).toHaveLength(2);
    const second = await supervisor.runTurn({
      teamId: s.team.id,
      threadId: 'thread-proof-ok',
      kind: 'user',
      prompt: 'Thanks',
      runtime: 'antigravity',
      model: 'gemini-4-hydrogen',
    });
    expect(second.status).toBe('completed');
    expect(second.assistantText).toBe('Second plain reply.');
    expect(sessionPrompts[0]).toHaveLength(3);
  });

  it('catches standalone used-up allowance answers without an error frame and fails over', async () => {
    const { s, supervisor } = setup([acct('acct-a'), acct('acct-b')], ({ sIdx, emit }) => {
      if (sIdx === 0) {
        emit([
          { kind: 'text_delta', text: '积分不足' },
          { kind: 'turn_ended', outcome: { kind: 'completed' } },
        ]);
        return;
      }
      emit([
        { kind: 'tool_call_started', callId: 'tc-b', tool: 'list_tasks', input: {} },
        { kind: 'tool_call_ended', callId: 'tc-b', result: { ok: true }, isError: false },
        { kind: 'text_delta', text: 'Recovered on acct-b.' },
        { kind: 'turn_ended', outcome: { kind: 'completed' } },
      ]);
    });
    const res = await supervisor.runTurn({
      teamId: s.team.id,
      threadId: 'thread-standalone-zh',
      kind: 'user',
      prompt: 'Check tasks',
      runtime: 'antigravity',
      model: 'gemini-4-hydrogen',
    });
    expect(res.status).toBe('completed');
    expect(res.assistantText).toBe('Recovered on acct-b.');
  });

  const onlyTalks = ({ emit }: { emit: (events: unknown[]) => void }) =>
    emit([
      { kind: 'text_delta', text: '已派发任务' },
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    ]);
  const turn = (s: ReturnType<typeof setup>['s'], threadId: string) => ({
    teamId: s.team.id,
    threadId,
    kind: 'user' as const,
    prompt: 'Dispatch a task',
    runtime: 'antigravity' as const,
    model: 'gemini-4-hydrogen',
  });

  it('checks again once the last tool call is old: an allowance can run out in the middle of a session', async () => {
    let calls = true;
    const { s, supervisor } = setup([acct('acct-a')], (ctx) => {
      if (!calls) return onlyTalks(ctx);
      ctx.emit([
        { kind: 'tool_call_started', callId: 'tc', tool: 'dispatch_task', input: {} },
        { kind: 'tool_call_ended', callId: 'tc', result: { ok: true }, isError: false },
        { kind: 'text_delta', text: 'Dispatched.' },
        { kind: 'turn_ended', outcome: { kind: 'completed' } },
      ]);
    });
    expect((await supervisor.runTurn(turn(s, 'thread-proof-old'))).status).toBe('completed');
    calls = false;
    expect((await supervisor.runTurn(turn(s, 'thread-proof-old'))).status).toBe('completed');
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now + TOOL_CALL_VOUCHES_MS + 1);
    try {
      const late = await supervisor.runTurn(turn(s, 'thread-proof-old'));
      expect(late.status).toBe('failed');
      expect(late.assistantText).toBe('');
    } finally {
      clock.mockRestore();
    }
  });

  it('checks an ACP CLI, whose account Cairn does not know', async () => {
    const { s, supervisor } = setup([], onlyTalks);
    const res = await supervisor.runTurn({
      ...turn(s, 'thread-proof-no-account'),
      runtime: 'acp',
      model: 'doubao/deepseek',
    });
    expect(res.status).toBe('failed');
    expect(res.assistantText).toBe('');
    expect(res.error).toContain('without any tools');
  });

  it('checks the account it moved to as well', async () => {
    const { s, supervisor, sessionPrompts } = setup([acct('acct-a'), acct('acct-b')], onlyTalks);
    const res = await supervisor.runTurn(turn(s, 'thread-proof-both'));
    expect(res.status).toBe('failed');
    expect(res.assistantText).toBe('');
    expect(sessionPrompts[1]).toHaveLength(2);
  });
});
