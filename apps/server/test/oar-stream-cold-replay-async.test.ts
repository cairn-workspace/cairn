import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { team } from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';
import { OarStreamStore, oarStreamPath } from '../src/services/oar/oar-stream-store.js';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

async function seedCold(count: number, n: number) {
  const root = mkdtempSync(join(tmpdir(), 'cairn-oar-perf-'));
  dirs.push(root);
  const streamsDir = join(root, 'streams');
  mkdirSync(streamsDir, { recursive: true });
  const db = openMemoryDb();
  seed(db);
  const teamId = db.select().from(team).all()[0]?.id ?? 'team-1';
  const store = new OarStreamStore({ db, streamsDir });
  const ids: string[] = [];
  const pad = 'x'.repeat(650);
  for (let s = 0; s < count; s += 1) {
    const created = await store.createSession({ teamId, kind: 'worker', runtime: 'claude' });
    const id = created.id;
    ids.push(id);
    const lines = Array.from({ length: n }, (_, k) =>
      JSON.stringify({
        v: 1,
        sessionId: id,
        runEpoch: 1,
        oarSeq: k + 1,
        globalSeq: k + 1,
        at: 1700000000001 + k,
        kind: 'assistant',
        payload: { text: `${id}-${k}-${pad}` },
      }),
    );
    writeFileSync(oarStreamPath(streamsDir, id), `${lines.join('\n')}\n`);
  }
  return { store, ids };
}

describe('OarStreamStore.read async cold replay (#5839)', () => {
  it('replays 12x1000 cold sessions completely', async () => {
    const { store, ids } = await seedCold(12, 1000);
    const results = await Promise.all(
      ids.map((sessionId) =>
        store.read({ sessionId, viewKind: 'worker', afterSeq: 0, limit: 1000 }),
      ),
    );
    for (const [i, res] of results.entries()) {
      expect(res.sessionId).toBe(ids[i]);
      expect(res.latestGlobalSeq).toBe(1000);
      expect(res.records).toHaveLength(1000);
      expect(res.records[0]?.globalSeq).toBe(1);
      expect(res.records[999]?.globalSeq).toBe(1000);
    }
  });

  it('hands the event loop back while it parses a long session', async () => {
    const { store, ids } = await seedCold(1, 1000);
    const parse = vi.spyOn(JSON, 'parse');
    let longestRun = 0;
    let parsedAtLastTurn = 0;
    const turn = () => {
      longestRun = Math.max(longestRun, parse.mock.calls.length - parsedAtLastTurn);
      parsedAtLastTurn = parse.mock.calls.length;
    };
    let ticking = true;
    const tick = () => {
      turn();
      if (ticking) setImmediate(tick);
    };
    setImmediate(tick);
    await store.read({ sessionId: ids[0] as string, viewKind: 'worker', afterSeq: 0, limit: 1000 });
    ticking = false;
    turn();
    expect(parse.mock.calls.length).toBeGreaterThanOrEqual(1000);
    expect(longestRun).toBeLessThan(500);
  });
});
