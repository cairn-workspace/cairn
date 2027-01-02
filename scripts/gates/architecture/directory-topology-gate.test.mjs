import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  evaluateSlice,
  loadTopology,
  runDirectoryTopologyGate,
  scanSliceState,
  validateTopologySchema,
  writeSliceRatchet,
} from './directory-topology-gate.mjs';

test('v1.0 FROZEN directory-topology.json passes schema validation and live repo gate', () => {
  const topology = loadTopology();
  assert.deepEqual(validateTopologySchema(topology), []);
  assert.ok(topology.slices.server.targetDirs.includes('accounts'));
  assert.ok(topology.slices.server.targetDirs.includes('system'));
  assert.ok(topology.duneSlots.harnessSlot.requiredFields.includes('listModels'));

  const res = runDirectoryTopologyGate();
  assert.equal(res.ok, true, JSON.stringify(res.violations));
  assert.equal(res.summary.length, 6);
});

test('monotonic ratchet rejects new unplaced root files and unregistered dirs while allowing reductions', () => {
  const spec = {
    root: 'packages/shared/src',
    ratchetFile: 'scripts/gates/architecture/ratchets/shared.json',
    allowedRootFiles: ['index.ts'],
    targetDirs: ['contracts', 'tools'],
  };
  const ratchet = {
    locked: false,
    unplacedRootFiles: ['legacy-a.ts', 'legacy-b.ts'],
    legacyDirs: ['old-dir'],
  };
  assert.deepEqual(
    evaluateSlice('shared', spec, { unplacedRootFiles: ['legacy-a.ts'], legacyDirs: [] }, ratchet),
    [],
  );
  const violations = evaluateSlice(
    'shared',
    spec,
    { unplacedRootFiles: ['legacy-a.ts', 'brand-new.ts'], legacyDirs: ['rogue-dir'] },
    ratchet,
  );
  assert.equal(violations.length, 2);
  assert.match(violations[0], /brand-new\.ts/);
  assert.match(violations[1], /rogue-dir/);
});

test('locked slice enforces exact set equality with zero unplaced files or legacy dirs', (t) => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'cairn-topology-test-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const spec = {
    issue: 8199,
    root: 'packages/shared/src',
    ratchetFile: 'scripts/gates/architecture/ratchets/shared.json',
    allowedRootFiles: ['index.ts'],
    targetDirs: ['contracts', 'tools'],
  };
  mkdirSync(path.join(tmp, 'packages/shared/src/contracts'), { recursive: true });
  writeFileSync(path.join(tmp, 'packages/shared/src/index.ts'), 'export {};\n');

  const written = writeSliceRatchet(tmp, 'shared', spec, { lockIfClean: true });
  assert.equal(written.locked, true);
  assert.deepEqual(evaluateSlice('shared', spec, scanSliceState(tmp, spec), written), []);

  writeFileSync(path.join(tmp, 'packages/shared/src/stray.ts'), 'export {};\n');
  const drift = evaluateSlice('shared', spec, scanSliceState(tmp, spec), written);
  assert.equal(drift.length, 1);
  assert.match(drift[0], /stray\.ts/);
});

test('runDirectoryTopologyGate verifies roleSlot.exactFiles against packages/shared/src/roles on disk', (t) => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'cairn-role-slot-disk-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const rolesDir = path.join(tmp, 'packages/shared/src/roles');
  mkdirSync(rolesDir, { recursive: true });
  for (const name of ['coordinator.ts', 'worker.ts', 'side-chat.ts', 'oneshot.ts']) {
    writeFileSync(path.join(rolesDir, name), 'export {};\n');
  }

  const baseTopology = loadTopology();
  const serverSpec = baseTopology.slices.server;
  const serverRatchetPath = path.join(tmp, serverSpec.ratchetFile);
  mkdirSync(path.dirname(serverRatchetPath), { recursive: true });
  writeFileSync(
    serverRatchetPath,
    JSON.stringify({ slice: 'server', locked: true, unplacedRootFiles: [], legacyDirs: [] }),
  );
  const topologyPath = path.join(tmp, 'directory-topology.json');

  const phantomTopology = {
    ...baseTopology,
    slices: { server: serverSpec },
    duneSlots: {
      ...baseTopology.duneSlots,
      roleSlot: {
        ...baseTopology.duneSlots.roleSlot,
        exactFiles: ['coordinator.ts', 'worker.ts', 'helper.ts', 'side-chat.ts', 'oneshot.ts'],
      },
    },
  };
  writeFileSync(topologyPath, JSON.stringify(phantomTopology, null, 2));
  const phantomRes = runDirectoryTopologyGate({ repoRoot: tmp, topologyPath });
  assert.equal(phantomRes.ok, false);
  assert.ok(
    phantomRes.violations.some((v) => v.includes('[roleSlot]') && v.includes('helper.ts')),
    `expected [roleSlot] violation mentioning helper.ts, got: ${JSON.stringify(phantomRes.violations)}`,
  );

  const validTopology = {
    ...baseTopology,
    slices: { server: serverSpec },
  };
  writeFileSync(topologyPath, JSON.stringify(validTopology, null, 2));
  assert.deepEqual(runDirectoryTopologyGate({ repoRoot: tmp, topologyPath }).violations, []);

  writeFileSync(path.join(rolesDir, 'helper.ts'), 'export {};\n');
  const extraRes = runDirectoryTopologyGate({ repoRoot: tmp, topologyPath });
  assert.equal(extraRes.ok, false);
  assert.ok(
    extraRes.violations.some((v) => v.includes('[roleSlot]') && v.includes('helper.ts')),
    `expected [roleSlot] violation mentioning extra helper.ts, got: ${JSON.stringify(extraRes.violations)}`,
  );
});
