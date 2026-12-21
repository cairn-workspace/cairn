import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { team } from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';
import { OarStreamStore, oarStreamPath } from '../src/services/oar/oar-stream-store.js';

const dirs: string[] = [];
afterEach(() => {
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
  it('replays 12x1000 cold sessions with 100% completeness and low event loop lag', async () => {
    const { store, ids } = await seedCold(12, 1000);
    let maxLagMs = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      const lag = now - last - 10;
      if (lag > maxLagMs) maxLagMs = lag;
      last = now;
    }, 10);
    const t0 = performance.now();
    const results = await Promise.all(
      ids.map((sessionId) =>
        store.read({ sessionId, viewKind: 'worker', afterSeq: 0, limit: 1000 }),
      ),
    );
    const totalMs = performance.now() - t0;
    clearInterval(timer);
    console.log(
      `[BENCH] cold12x1000 totalMs=${totalMs.toFixed(1)} maxLagMs=${maxLagMs.toFixed(1)}`,
    );
    for (const [i, res] of results.entries()) {
      expect(res.sessionId).toBe(ids[i]);
      expect(res.latestGlobalSeq).toBe(1000);
      expect(res.records).toHaveLength(1000);
      expect(res.records[0]?.globalSeq).toBe(1);
      expect(res.records[999]?.globalSeq).toBe(1000);
    }
    expect(maxLagMs).toBeLessThan(50);
  });
});
