import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadTopology } from './directory-topology-gate.mjs';
import {
  applyTopologyToDocument,
  BEGIN_MARKER,
  collectRatchetCounts,
  END_MARKER,
  renderRatchetCountsMarkdown,
  renderTopologyMarkdown,
  syncTopologyFile,
} from './sync-agents-topology.mjs';

test('renderTopologyMarkdown outputs deterministic public table and live ratchet counts', () => {
  const md = renderTopologyMarkdown(loadTopology());
  assert.match(md, /`accounts\/`/);
  assert.match(md, /`system\/`/);
  assert.match(md, /listModels/);
  assert.match(md, /coordinator\.ts, worker\.ts, helper\.ts, side-chat\.ts, oneshot\.ts/);
  assert.match(md, /### Live Ratchet & Baseline Counts/);
  assert.match(md, /`scripts\/gates\/architecture\/ratchets\/\*\.json`/);
  assert.match(md, /`scripts\/gates\/nsh-motion-baseline\.json`/);
  assert.match(md, /`scripts\/gates\/type-escape-baseline\.json`/);
});

test('collectRatchetCounts aggregates architecture ratchets and baseline JSONs deterministically', (t) => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'cairn-ratchet-counts-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  mkdirSync(path.join(tmp, 'scripts/gates/architecture/ratchets'), { recursive: true });

  writeFileSync(
    path.join(tmp, 'scripts/gates/architecture/ratchets/a.json'),
    JSON.stringify({ slice: 'alpha', locked: true, unplacedRootFiles: [], legacyDirs: [] }),
  );
  writeFileSync(
    path.join(tmp, 'scripts/gates/architecture/ratchets/b.json'),
    JSON.stringify({
      slice: 'beta',
      locked: false,
      unplacedRootFiles: ['foo.ts'],
      legacyDirs: ['old', 'legacy'],
    }),
  );
  writeFileSync(
    path.join(tmp, 'scripts/gates/nsh-motion-baseline.json'),
    JSON.stringify({ files: { 'a.tsx': 3, 'b.tsx': 4 } }),
  );
  writeFileSync(
    path.join(tmp, 'scripts/gates/type-escape-baseline.json'),
    JSON.stringify({ asUnknownAs: 10, asAny: 1, biomeIgnore: 2 }),
  );
  writeFileSync(
    path.join(tmp, 'scripts/gates/nsh-reachable-baseline.json'),
    JSON.stringify(['dead-a', 'dead-b']),
  );
  writeFileSync(
    path.join(tmp, 'scripts/gates/platform-parity-ratchet.json'),
    JSON.stringify({ ts: { 'x.ts': 2 }, rust: { 'y.rs': 3 } }),
  );

  const rows = collectRatchetCounts(tmp);
  const bySource = new Map(rows.map((r) => [r.source, r]));
  assert.equal(bySource.get('scripts/gates/architecture/ratchets/*.json')?.remaining, 3);
  assert.match(
    bySource.get('scripts/gates/architecture/ratchets/*.json')?.detail ?? '',
    /1\/2 locked; unlocked: `beta` \(1 unplaced, 2 legacyDir\)/,
  );
  assert.equal(bySource.get('scripts/gates/nsh-motion-baseline.json')?.remaining, 7);
  assert.equal(bySource.get('scripts/gates/type-escape-baseline.json')?.remaining, 13);
  assert.equal(
    bySource.get('scripts/gates/type-escape-baseline.json')?.detail,
    'asUnknownAs=10, asAny=1, biomeIgnore=2',
  );
  assert.equal(bySource.get('scripts/gates/nsh-reachable-baseline.json')?.remaining, 2);
  assert.equal(bySource.get('scripts/gates/platform-parity-ratchet.json')?.remaining, 5);

  const md = renderRatchetCountsMarkdown(rows);
  assert.match(md, /\| `scripts\/gates\/nsh-motion-baseline\.json` \| 7 \| 2 files \|/);
  assert.match(
    md,
    /\| `scripts\/gates\/type-escape-baseline\.json` \| 13 \| asUnknownAs=10, asAny=1, biomeIgnore=2 \|/,
  );
});

test('collectRatchetCounts handles empty repo cleanly and rejects malformed JSON', (t) => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'cairn-ratchet-edge-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  assert.deepEqual(collectRatchetCounts(tmp), []);
  assert.equal(renderRatchetCountsMarkdown([]), '');

  mkdirSync(path.join(tmp, 'scripts/gates'), { recursive: true });
  writeFileSync(path.join(tmp, 'scripts/gates/type-escape-baseline.json'), '{not-json');
  assert.throws(() => collectRatchetCounts(tmp), /Invalid JSON/);
});

test('syncTopologyFile detects drift in --check mode and stays idempotent after write', (t) => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'cairn-sync-topology-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const doc = path.join(tmp, 'AGENTS.md');
  writeFileSync(doc, `# Header\n${BEGIN_MARKER}\nstale\n${END_MARKER}\n# Footer\n`);

  assert.equal(syncTopologyFile(doc, { check: true }).ok, false);
  const writeRes = syncTopologyFile(doc, { check: false });
  assert.equal(writeRes.ok, true);
  assert.equal(writeRes.changed, true);
  assert.equal(syncTopologyFile(doc, { check: true }).ok, true);
  const synced = readFileSync(doc, 'utf8');
  assert.match(synced, /# Footer/);
  assert.match(synced, /### Live Ratchet & Baseline Counts/);

  assert.throws(() => applyTopologyToDocument('# no markers', 'body'), /Missing/);
});
