import type { StdioMcpProbeResult, StdioMcpServerSpec } from '@cairn/oar-runtime/stdio-mcp-proxy';
import type { MachineSyncDesiredMcp } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { createStdioMcpChecker } from '../src/sync/mcp-checks.js';

const ECHO_TOOL = { name: 'echo', description: 'Echo text', inputSchema: { type: 'object' } };

function server(id: string, args: string[] = []): MachineSyncDesiredMcp {
  return { id, slug: id, command: `/bin/${id}`, args, env: {} };
}

function fakeProbe(results: Record<string, StdioMcpProbeResult>) {
  const calls: StdioMcpServerSpec[] = [];
  const pending: Array<() => void> = [];
  const probe = (spec: StdioMcpServerSpec): Promise<StdioMcpProbeResult> => {
    calls.push(spec);
    const result = results[spec.slug] ?? { ok: false, reason: 'no fake result' };
    return new Promise((resolve) => pending.push(() => resolve(result)));
  };
  const finishAll = (): void => {
    for (const finish of pending.splice(0)) finish();
  };
  return { calls, probe, finishAll };
}

describe('runner MCP checks', () => {
  it('checks each server once, even when the list arrives again mid-check, and reports tools or the reason', async () => {
    const fake = fakeProbe({
      good: { ok: true, tools: [ECHO_TOOL] },
      broken: { ok: false, reason: 'command not found: /bin/broken' },
    });
    const checker = createStdioMcpChecker({ probe: fake.probe });

    checker.update([server('good'), server('broken')]);
    checker.update([server('good'), server('broken')]);
    fake.finishAll();
    await checker.idle();
    checker.update([server('good'), server('broken')]);
    await checker.idle();

    expect(fake.calls.map((spec) => spec.slug)).toEqual(['good', 'broken']);
    expect(checker.unreported()).toEqual([
      { connectorId: 'good', available: true, reason: null, tools: [ECHO_TOOL] },
      { connectorId: 'broken', available: false, reason: 'command not found: /bin/broken' },
    ]);
  });

  it('stops reporting a result once the server has been told', async () => {
    const fake = fakeProbe({ good: { ok: true, tools: [] } });
    const checker = createStdioMcpChecker({ probe: fake.probe });

    checker.update([server('good')]);
    fake.finishAll();
    await checker.idle();
    checker.markReported(checker.unreported());

    expect(checker.unreported()).toEqual([]);
  });

  it('checks a server again after its command changes', async () => {
    const fake = fakeProbe({ good: { ok: true, tools: [ECHO_TOOL] } });
    const checker = createStdioMcpChecker({ probe: fake.probe });

    checker.update([server('good')]);
    fake.finishAll();
    await checker.idle();
    checker.markReported(checker.unreported());
    checker.update([server('good', ['--stdio'])]);
    fake.finishAll();
    await checker.idle();

    expect(fake.calls.map((spec) => spec.args)).toEqual([[], ['--stdio']]);
    expect(checker.unreported()).toHaveLength(1);
  });

  it('retries a failed server only after the retry delay', async () => {
    let clock = 1_000;
    const fake = fakeProbe({ broken: { ok: false, reason: 'exited with code 1: boom' } });
    const checker = createStdioMcpChecker({
      probe: fake.probe,
      retryFailedMs: 600_000,
      now: () => clock,
    });

    checker.update([server('broken')]);
    fake.finishAll();
    await checker.idle();
    clock += 599_999;
    checker.update([server('broken')]);
    await checker.idle();
    expect(fake.calls).toHaveLength(1);

    clock += 1;
    checker.update([server('broken')]);
    fake.finishAll();
    await checker.idle();
    expect(fake.calls).toHaveLength(2);
  });

  it('drops the result of a server removed while its check was running', async () => {
    const fake = fakeProbe({ good: { ok: true, tools: [] } });
    const checker = createStdioMcpChecker({ probe: fake.probe });

    checker.update([server('good')]);
    checker.update([]);
    fake.finishAll();
    await checker.idle();

    expect(checker.unreported()).toEqual([]);
  });
});
