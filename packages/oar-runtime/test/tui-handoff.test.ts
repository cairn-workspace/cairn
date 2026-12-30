import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StreamAppendRequest, StreamRecordInput } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { OarStreamRecordPump } from '../src/engine/record-pump.js';
import {
  buildTuiResumeCommand,
  GuiTuiHandoffCoordinator,
  readIncrementalJsonlRecords,
} from '../src/engine/tui-handoff.js';

describe('Area 5: §11 GUI ⇄ TUI Same-Session Exclusive --resume <id> Handoff', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  test('builds native CLI resume commands for claude-code, codex, and pi', () => {
    expect(
      buildTuiResumeCommand({ runtime: 'claude-code', runtimeSessionId: 'claude-123' }),
    ).toEqual({ command: 'claude', args: ['--resume', 'claude-123'] });

    expect(buildTuiResumeCommand({ runtime: 'codex', runtimeSessionId: 'codex-456' })).toEqual({
      command: 'codex',
      args: ['resume', 'codex-456'],
    });

    expect(
      buildTuiResumeCommand({
        runtime: 'pi',
        runtimeSessionId: 'pi-789',
        sessionFile: '/tmp/pi-session.jsonl',
      }),
    ).toEqual({ command: 'pi', args: ['--session', '/tmp/pi-session.jsonl'] });
  });

  test('enforces OAR_ACTIVE -> HANDOFF_DRAINING -> TUI_ACTIVE -> OAR_ACTIVE and syncs newly appended JSONL lines', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-tui-handoff-'));
    dirs.push(dir);
    const transcriptPath = join(dir, 'session-123.jsonl');

    // Existing GUI history written before TUI handoff
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({ type: 'user', content: 'Initial GUI prompt' })}\n${JSON.stringify({
        type: 'assistant',
        content: 'Initial GUI reply',
      })}\n`,
      'utf8',
    );

    const coordinator = new GuiTuiHandoffCoordinator();
    const sid = 'cairn-sess-1';
    expect(coordinator.getState(sid)).toBe('OAR_ACTIVE');
    expect(coordinator.isComposerLocked(sid)).toBe(false);

    // Declining abort during active turn rolls back cleanly to OAR_ACTIVE
    const declined = await coordinator.beginHandoffToTui(sid, {
      isTurnActive: () => true,
      confirmAbort: () => false,
    });
    expect(declined).toEqual({ ok: false, state: 'OAR_ACTIVE', reason: 'aborted_by_user' });
    expect(coordinator.getState(sid)).toBe('OAR_ACTIVE');

    // Draining turn succeeds -> HANDOFF_DRAINING
    let active = true;
    const begun = await coordinator.beginHandoffToTui(sid, {
      isTurnActive: () => active,
      drainTurn: async () => {
        active = false;
      },
    });
    expect(begun).toEqual({ ok: true, state: 'HANDOFF_DRAINING' });
    expect(coordinator.isComposerLocked(sid)).toBe(true);

    // Activate TUI in exact worktreePath + materialized SessionOptions.env
    const launch = coordinator.activateTui(sid, {
      worktreePath: dir,
      env: { CLAUDE_CONFIG_DIR: '/tmp/isolated-claude', ANTHROPIC_API_KEY: null },
      runtime: 'claude-code',
      runtimeSessionId: 'claude-123',
      transcriptPath,
    });
    expect(coordinator.getState(sid)).toBe('TUI_ACTIVE');
    expect(coordinator.isComposerLocked(sid)).toBe(true);
    expect(launch.worktreePath).toBe(dir);
    expect(launch.env).toEqual({
      CLAUDE_CONFIG_DIR: '/tmp/isolated-claude',
      ANTHROPIC_API_KEY: null,
    });
    expect(launch.command).toBe('claude');
    expect(launch.args).toEqual(['--resume', 'claude-123']);

    // Simulate TUI writing 2 new complete turns + 1 incomplete trailing line
    appendFileSync(
      transcriptPath,
      `${JSON.stringify({ type: 'user', content: '/compact' })}\n${JSON.stringify({
        type: 'assistant',
        content: 'Compacted context in TUI',
      })}\n{"type":"assistant","content":"partial`,
      'utf8',
    );

    const appended: StreamRecordInput[] = [];
    const pump = new OarStreamRecordPump({
      sessionId: sid,
      runEpoch: 1,
      append: async (req: StreamAppendRequest) => {
        appended.push(...req.records);
        return {
          sessionId: req.sessionId,
          runEpoch: req.runEpoch,
          accepted: req.records.length,
          duplicates: 0,
          lastGlobalSeq: appended.length,
        };
      },
    });

    const completed = await coordinator.completeTuiHandoff(sid, { pump });
    expect(completed.state).toBe('OAR_ACTIVE');
    expect(completed.syncedCount).toBe(2);
    expect(coordinator.isComposerLocked(sid)).toBe(false);

    expect(appended.map((r) => ({ oarSeq: r.oarSeq, kind: r.kind }))).toEqual([
      { oarSeq: 0, kind: 'user' },
      { oarSeq: 1, kind: 'assistant' },
    ]);

    // Finish the partial line and verify incremental read picks up only that line
    appendFileSync(transcriptPath, ' trailing"}\n', 'utf8');
    const tail = readIncrementalJsonlRecords(transcriptPath, completed.nextByteOffset);
    expect(tail.records).toHaveLength(1);
    expect(tail.records[0]?.kind).toBe('assistant');
    expect(tail.records[0]?.payload).toEqual({ text: 'partial trailing' });
  });

  test('parses array content blocks, message roles, tool_use/tool_call/tool_result, and handles EOF offsets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-tui-jsonl-'));
    dirs.push(dir);
    const transcriptPath = join(dir, 'events.jsonl');

    expect(readIncrementalJsonlRecords(join(dir, 'missing.jsonl'), -5)).toEqual({
      records: [],
      nextByteOffset: 0,
    });

    const lines = [
      JSON.stringify({
        timestamp: 1001,
        role: 'user',
        message: null,
        content: ['hello', { text: 'world' }, { text: 123 }, null, { other: 'skip' }],
      }),
      JSON.stringify({
        timestamp: 1002,
        message: { role: 'assistant', content: [{ text: 'from-msg' }] },
      }),
      JSON.stringify({
        timestamp: 1003,
        type: 'tool_use',
        id: 'call-1',
        name: 'bash',
        input: { cmd: 'ls' },
      }),
      JSON.stringify({
        timestamp: 1004,
        type: 'tool_call',
        toolName: 'read_file',
      }),
      JSON.stringify({
        timestamp: 1005,
        type: 'tool_call',
      }),
      JSON.stringify({
        timestamp: 1006,
        type: 'tool_result',
        tool_use_id: 'call-1',
        output: { ok: true },
        is_error: true,
      }),
      JSON.stringify({
        timestamp: 1007,
        type: 'tool_result',
        content: 'done',
        isError: true,
      }),
      JSON.stringify({
        timestamp: 1008,
        type: 'tool_result',
        tool_use_id: 'call-2',
        content: 'ok',
      }),
      JSON.stringify({
        timestamp: 1009,
        type: 'custom_event',
        text: 'fallback-text',
      }),
      JSON.stringify({
        timestamp: 1010,
        type: 'custom_event',
        content: '   ',
      }),
    ];
    writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');

    const parsed = readIncrementalJsonlRecords(transcriptPath, 0);
    expect(parsed.records).toEqual([
      { at: 1001, kind: 'user', payload: { text: 'hello\nworld' } },
      { at: 1002, kind: 'assistant', payload: { text: 'from-msg' } },
      {
        at: 1003,
        kind: 'tool',
        payload: { phase: 'call', callId: 'call-1', toolName: 'bash', input: { cmd: 'ls' } },
      },
      {
        at: 1004,
        kind: 'tool',
        payload: { phase: 'call', callId: 'tui-1004', toolName: 'read_file', input: {} },
      },
      {
        at: 1005,
        kind: 'tool',
        payload: { phase: 'call', callId: 'tui-1005', toolName: 'tool', input: {} },
      },
      {
        at: 1006,
        kind: 'tool',
        payload: { phase: 'result', callId: 'call-1', output: '{"ok":true}', isError: true },
      },
      {
        at: 1007,
        kind: 'tool',
        payload: { phase: 'result', callId: 'tui-1007', output: 'done', isError: true },
      },
      {
        at: 1008,
        kind: 'tool',
        payload: { phase: 'result', callId: 'call-2', output: 'ok', isError: false },
      },
      { at: 1009, kind: 'assistant', payload: { text: 'fallback-text' } },
    ]);

    expect(readIncrementalJsonlRecords(transcriptPath, parsed.nextByteOffset)).toEqual({
      records: [],
      nextByteOffset: parsed.nextByteOffset,
    });
  });

  test('guards invalid handoff transitions, default confirmAbort=false, abortTurn, pi sessionFile, and missing transcriptPath', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-tui-guard-'));
    dirs.push(dir);
    const coordinator = new GuiTuiHandoffCoordinator();
    const sid = 'cairn-sess-guard';

    expect(() =>
      coordinator.activateTui(sid, {
        worktreePath: dir,
        env: {},
        runtime: 'pi',
        runtimeSessionId: 'pi-1',
      }),
    ).toThrow(/Cannot activate TUI/);

    const defaultDeclined = await coordinator.beginHandoffToTui(sid, {
      isTurnActive: () => true,
    });
    expect(defaultDeclined).toEqual({ ok: false, state: 'OAR_ACTIVE', reason: 'aborted_by_user' });

    const abortTurn = vi.fn();
    const confirmed = await coordinator.beginHandoffToTui(sid, {
      isTurnActive: () => true,
      confirmAbort: () => true,
      abortTurn,
    });
    expect(confirmed).toEqual({ ok: true, state: 'HANDOFF_DRAINING' });
    expect(abortTurn).toHaveBeenCalledTimes(1);

    const duplicate = await coordinator.beginHandoffToTui(sid, {
      isTurnActive: () => false,
    });
    expect(duplicate).toEqual({
      ok: false,
      state: 'HANDOFF_DRAINING',
      reason: 'cannot_begin_from_HANDOFF_DRAINING',
    });

    const launch = coordinator.activateTui(sid, {
      worktreePath: dir,
      env: {},
      runtime: 'pi',
      runtimeSessionId: 'pi-1',
      sessionFile: '/tmp/custom-pi.jsonl',
      transcriptPath: join(dir, 'nonexistent.jsonl'),
    });
    expect(launch.command).toBe('pi');
    expect(launch.args).toEqual(['--session', '/tmp/custom-pi.jsonl']);
    expect(launch.startByteOffset).toBe(0);
    expect(coordinator.getLaunchSpec(sid)).toEqual(launch);
  });

  test('rolls back to OAR_ACTIVE when beginHandoffToTui callbacks throw or reject', async () => {
    const coordinator = new GuiTuiHandoffCoordinator();
    const sid = 'cairn-sess-rollback';

    await expect(
      coordinator.beginHandoffToTui(sid, {
        isTurnActive: () => {
          throw new Error('status check failed');
        },
      }),
    ).rejects.toThrow('status check failed');
    expect(coordinator.getState(sid)).toBe('OAR_ACTIVE');
    expect(coordinator.isComposerLocked(sid)).toBe(false);
    expect(coordinator.getLaunchSpec(sid)).toBeNull();

    await expect(
      coordinator.beginHandoffToTui(sid, {
        isTurnActive: () => true,
        drainTurn: async () => {
          throw new Error('drain rejected');
        },
      }),
    ).rejects.toThrow('drain rejected');
    expect(coordinator.getState(sid)).toBe('OAR_ACTIVE');
    expect(coordinator.isComposerLocked(sid)).toBe(false);
    expect(coordinator.getLaunchSpec(sid)).toBeNull();

    await expect(
      coordinator.beginHandoffToTui(sid, {
        isTurnActive: () => true,
        confirmAbort: async () => {
          throw new Error('confirm rejected');
        },
      }),
    ).rejects.toThrow('confirm rejected');
    expect(coordinator.getState(sid)).toBe('OAR_ACTIVE');
    expect(coordinator.isComposerLocked(sid)).toBe(false);
    expect(coordinator.getLaunchSpec(sid)).toBeNull();

    await expect(
      coordinator.beginHandoffToTui(sid, {
        isTurnActive: () => true,
        confirmAbort: async () => true,
        abortTurn: async () => {
          throw new Error('abort rejected');
        },
      }),
    ).rejects.toThrow('abort rejected');
    expect(coordinator.getState(sid)).toBe('OAR_ACTIVE');
    expect(coordinator.isComposerLocked(sid)).toBe(false);
    expect(coordinator.getLaunchSpec(sid)).toBeNull();

    const recovered = await coordinator.beginHandoffToTui(sid, {
      isTurnActive: () => false,
    });
    expect(recovered).toEqual({ ok: true, state: 'HANDOFF_DRAINING' });
    expect(coordinator.isComposerLocked(sid)).toBe(true);
  });
});
