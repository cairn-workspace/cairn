import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  readDoubaoAccountUsage,
  readDoubaoWebSession,
  writeDoubaoWebSession,
} from '../src/doubao-usage.js';

const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('doubao web session atomic write and window metadata', () => {
  test('writeDoubaoWebSession replaces atomically without leftover temp files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'doubao-atomic-'));
    dirs.push(dir);
    const sessionPath = join(dir, 'web-session.json');
    writeDoubaoWebSession(
      { cookie: 'sessionid=first', updatedAt: '2026-12-29T00:00:00.000Z' },
      sessionPath,
    );
    writeDoubaoWebSession(
      { cookie: 'sessionid=second', updatedAt: '2026-12-29T00:01:00.000Z' },
      sessionPath,
    );
    expect(readDoubaoWebSession(sessionPath)?.cookie).toBe('sessionid=second');
    expect(readdirSync(dir)).toEqual(['web-session.json']);
  });

  test('readDoubaoAccountUsage populates human-readable name and inferred durationMs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'doubao-win-'));
    dirs.push(dir);
    const sessionPath = join(dir, 'web-session.json');
    writeDoubaoWebSession(
      { cookie: 'sessionid=ok', updatedAt: '2026-12-29T00:00:00.000Z' },
      sessionPath,
    );

    const fakeFetch = (async () =>
      new Response(
        JSON.stringify({
          code: 0,
          data: {
            window_limit_section: {
              window_limit_groups: [
                {
                  group_key: 'rolling_5h',
                  title: '5小时额度',
                  used_percent: 42,
                  end_time: 1_800_000_000,
                },
                {
                  group_key: 'weekly_pool',
                  title: '每周额度',
                  used_percent: 15,
                  end_time: 1_800_500_000,
                },
              ],
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;

    const snapshot = await readDoubaoAccountUsage(
      { kind: 'available', id: 'doubao', command: 'doubao' } as never,
      { env: { DOUBAO_WEB_SESSION_FILE: sessionPath } },
      { fetchImpl: fakeFetch },
    );
    expect(snapshot.kind).toBe('available');
    if (snapshot.kind !== 'available') return;
    expect(snapshot.windows[0]).toMatchObject({
      id: 'rolling_5h',
      name: '5小时额度',
      label: '5小时额度',
      durationMs: 5 * 3_600_000,
    });
    expect(snapshot.windows[1]).toMatchObject({
      id: 'weekly_pool',
      name: '每周额度',
      label: '每周额度',
      durationMs: 7 * 86_400_000,
    });
  });
});
