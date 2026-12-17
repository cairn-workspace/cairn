import { describe, expect, it } from 'vitest';
import * as model from '../src/runs/run-items.js';

describe('trace ledger model', () => {
  it('formats the header in the active locale', () => {
    expect(model.formatRunHeader(Date.UTC(2026, 10, 28, 12), 'zh')).toMatch(/2026.*11.*28/);
    expect(model.formatRunHeader(Date.UTC(2026, 10, 28, 12), 'en')).toMatch(/Nov.*28.*2026/);
  });
  it('gives a turn row only the clock for today and the day for older turns', () => {
    const now = new Date(2026, 10, 28, 18).getTime();
    expect(model.formatRunTime(new Date(2026, 10, 28, 17, 8).getTime(), 'zh', now)).toBe('17:08');
    expect(model.formatRunTime(new Date(2026, 10, 27, 9, 5).getTime(), 'zh', now)).toMatch(
      /11.*27.*09:05/,
    );
  });
  it('names a tool call with its own argument so two bash calls read apart', () => {
    expect(model.toolTarget('bash', { command: 'ls docs' })).toBe('bash ls docs');
    expect(model.toolTarget('read', { path: 'CONTRIBUTING.md' })).toBe('read CONTRIBUTING.md');
    expect(model.toolTarget('notify_user', null)).toBe('notify_user');
  });
  it('rejects a foreign run and orders filtered runs newest first', () => {
    const rows = [
      { id: 'b', kind: 'coordinator', threadId: 't', at: 2, status: 'failed', firstLine: 'second', woke: true },
      { id: 'a', kind: 'coordinator', threadId: 't', at: 1, status: 'done', firstLine: 'first', woke: false },
      { id: 'foreign', kind: 'coordinator', threadId: 'other', at: 3, status: 'done', firstLine: 'first', woke: false },
    ] as any;
    const scope = { kind: 'coordinator', threadId: 't' } as const;
    expect(model.selectLedgerRuns(rows, scope, 'all', false, '').map((r) => r.id)).toEqual(['b', 'a']);
    expect(model.selectLedgerRuns(rows, scope, 'all', true, '').map((r) => r.id)).toEqual(['b']);
    expect(model.selectLedgerRuns(rows, scope, 'all', false, 'first').map((r) => r.id)).toEqual(['a']);
    expect(model.scopedRunId(rows, scope, 'foreign')).toBeNull();
  });
  it('keeps one row for a notification and strips the wake marker line', () => {
    const trace = {
      usage: { input: 100, output: 300, cacheRead: 300, cacheWrite: 0 },
      items: [
        { kind: 'reply', id: 'dup', at: 3, text: '任务完成了' },
        { kind: 'tool', id: 'n', at: 2, name: 'notify_user', arguments: { message: '任务完成了' }, result: null, isError: false, endedAt: 2, truncated: false },
        { kind: 'model', id: 'm', at: 1, model: 'x', usage: { input: 1, output: 300, cacheRead: 0, cacheWrite: 0 }, startedAt: 0, endedAt: 2000 },
      ],
    } as any;
    const items = model.ledgerItems(trace);
    expect(items.map((item) => item.id)).toEqual(['m', 'n']);
    expect(model.defaultItem(items)?.id).toBe('n');
    expect(model.promptDisplayText('[wake:settle] provenance=watch:t1\nTask done')).toBe('Task done');
    expect(
      model.promptDisplayText(
        '[Forwarded verbatim from the owner]\n> 加一个 sub(a,b)\n[End of forwarded owner message]',
      ),
    ).toBe('加一个 sub(a,b)');
    const stats = model.traceStats(trace, items);
    expect(stats.tokensPerSecond).toBe(150);
    expect(stats.cacheHit).toBe(75);
    expect(model.placeSpans(items, false).map((p) => p.left)).toEqual([0, 0.5]);
  });
});
