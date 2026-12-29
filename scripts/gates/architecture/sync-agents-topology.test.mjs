import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadTopology } from './directory-topology-gate.mjs';
import {
  applyTopologyToDocument,
  BEGIN_MARKER,
  END_MARKER,
  renderTopologyMarkdown,
  syncTopologyFile,
} from './sync-agents-topology.mjs';

test('renderTopologyMarkdown outputs deterministic public table including accounts, system, and listModels', () => {
  const md = renderTopologyMarkdown(loadTopology());
  assert.match(md, /`accounts\/`/);
  assert.match(md, /`system\/`/);
  assert.match(md, /listModels/);
  assert.match(md, /coordinator\.ts, worker\.ts, helper\.ts, side-chat\.ts, oneshot\.ts/);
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
  assert.match(readFileSync(doc, 'utf8'), /# Footer/);

  assert.throws(() => applyTopologyToDocument('# no markers', 'body'), /Missing/);
});
