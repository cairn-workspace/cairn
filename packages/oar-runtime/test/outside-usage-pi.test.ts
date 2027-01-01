import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanPiOutsideUsage } from '../src/usage/outside-usage-pi.js';
import { OutsideUsageCache } from '../src/usage/parse-cache.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-pi-usage-'));
  tempDirs.push(dir);
  return dir;
}

describe('scanPiOutsideUsage', () => {
  it('parses session headers, message/usage/compaction entries, and scopes dedupe keys per session', async () => {
    const home = makeTempHome();
    const sessionsDir = join(home, '.pi', 'agent', 'sessions', 'proj-a');
    mkdirSync(sessionsDir, { recursive: true });

    const now = Date.now();
    const isoTs = new Date(now - 10_000).toISOString();
    const fileA = join(sessionsDir, 'session-a.jsonl');
    const fileB = join(sessionsDir, 'session-b.jsonl');

    writeFileSync(
      fileA,
      [
        JSON.stringify({ type: 'session', id: 'sess-alpha', cwd: '/repo/alpha' }),
        'not-json-with-"usage"',
        JSON.stringify({ type: 'other', usage: { input: 10, output: 5 }, timestamp: now }),
        JSON.stringify({
          type: 'message',
          id: 'e1',
          timestamp: isoTs,
          message: {
            model: 'claude-sonnet-4',
            provider: 'anthropic',
            usage: {
              input: 100,
              output: 40,
              cacheRead: 20,
              cacheWrite: 10,
              reasoning: 15,
              cost: { total: 0.012 },
            },
          },
        }),
        JSON.stringify({
          type: 'usage',
          id: 'e2',
          timestamp: now - 5_000,
          model: 'gpt-5',
          provider: 'openai',
          usage: { input: 50, output: 25 },
        }),
        JSON.stringify({
          type: 'compaction',
          timestamp: now - 2_000,
          usage: { input: 0, output: 0 },
        }),
        JSON.stringify({
          type: 'compaction',
          timestamp: now - 1_000,
          usage: { input: 30, output: 12 },
        }),
        JSON.stringify({
          type: 'usage',
          id: 'no-ts',
          usage: { input: 10, output: 5 },
        }),
      ].join('\n'),
    );

    writeFileSync(
      fileB,
      [
        JSON.stringify({
          type: 'message',
          id: 'e1',
          timestamp: now - 3_000,
          cwd: '/repo/beta',
          message: {
            usage: { input: 200, output: 60 },
          },
        }),
      ].join('\n'),
    );

    const cache = new OutsideUsageCache(':memory:');
    const errors: unknown[] = [];
    try {
      await scanPiOutsideUsage(
        { userHome: home, since: now - 60_000, cairnDirs: [] },
        cache,
        (err) => errors.push(err),
      );
      expect(errors).toEqual([]);
      const rows = cache.rowsSince(0).sort((a, b) => a.at - b.at);
      expect(rows).toHaveLength(4);

      expect(rows[0]).toMatchObject({
        tool: 'pi',
        sessionId: 'sess-alpha',
        dedupeKey: 'sess-alpha:e1',
        folder: '/repo/alpha',
        model: 'claude-sonnet-4',
        provider: 'anthropic',
        input: 100,
        output: 40,
        cacheRead: 20,
        cacheWrite: 10,
        thinking: 15,
        costUsd: 0.012,
      });

      expect(rows[1]).toMatchObject({
        tool: 'pi',
        sessionId: 'sess-alpha',
        dedupeKey: 'sess-alpha:e2',
        model: 'gpt-5',
        provider: 'openai',
        input: 50,
        output: 25,
      });

      expect(rows[2]).toMatchObject({
        tool: 'pi',
        sessionId: 'session-b',
        dedupeKey: 'session-b:e1',
        folder: '/repo/beta',
        model: 'pi',
        provider: 'pi',
        input: 200,
        output: 60,
      });

      expect(rows[3]).toMatchObject({
        tool: 'pi',
        sessionId: 'sess-alpha',
        model: 'pi',
        provider: 'pi',
        input: 30,
        output: 12,
      });
    } finally {
      cache.close();
    }
  });
});
