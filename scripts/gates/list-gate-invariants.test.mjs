import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AGENTS_MAX_LINES,
  checkAgentsPolicy,
  listGateInvariants,
} from './list-gate-invariants.mjs';

test('negative controls: rejects subdirectory AGENTS.md files and root AGENTS.md at or above 40 lines', (t) => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'cairn-agents-policy-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  mkdirSync(path.join(tmp, 'apps/server'), { recursive: true });
  writeFileSync(
    path.join(tmp, 'AGENTS.md'),
    `${Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n')}\n`,
  );
  writeFileSync(path.join(tmp, 'apps/server/AGENTS.md'), '# Subdir rules\n');

  const res = checkAgentsPolicy(tmp);
  assert.equal(res.ok, false);
  assert.equal(res.rootLines, 40);
  assert.deepEqual(res.subdirFiles, ['apps/server/AGENTS.md']);
  assert.equal(res.errors.length, 2);
});

test('repo keeps one thin root AGENTS.md under 40 lines with zero subdirectory AGENTS.md files', () => {
  const res = checkAgentsPolicy();
  assert.deepEqual(res.errors, []);
  assert.equal(res.ok, true);
  assert.equal(res.rootExists, true);
  assert.equal(res.subdirFiles.length, 0);
  assert.ok(res.rootLines > 0 && res.rootLines < AGENTS_MAX_LINES);
});

test('listGateInvariants discovers repository gates with remediation commands and summaries', () => {
  const gates = listGateInvariants();
  assert.ok(gates.length >= 20, `expected >= 20 gates, got ${gates.length}`);
  const byName = new Map(gates.map((g) => [g.name, g]));
  assert.ok(byName.has('oar-boundary-gate'));
  assert.ok(byName.has('nsh-ui-ssot-gate'));
  assert.ok(byName.has('directory-topology-gate'));
  for (const gate of gates) {
    assert.ok(gate.summary.length > 0, `${gate.name} missing summary`);
    assert.match(gate.remediation, /^node scripts\/gates\/.+\.mjs$/);
  }
});
