import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  classifyTlcResult,
  discoverTlaChecks,
  TLA_TOOLS_SHA256,
  TLA_TOOLS_VERSION,
} from './tla-tlc-check.mjs';

const ROOT = resolve(import.meta.dirname, '../..');

test('classifyTlcResult enforces baseline exit 0 and genuine Mut invariant violations', () => {
  assert.equal(classifyTlcResult({ isMut: false, status: 0, output: 'No error' }).ok, true);
  assert.equal(classifyTlcResult({ isMut: false, status: 12, output: 'is violated.' }).ok, false);

  assert.equal(
    classifyTlcResult({
      isMut: true,
      status: 12,
      output: 'Error: Invariant SafetyInv is violated.',
    }).ok,
    true,
  );
  assert.equal(
    classifyTlcResult({
      isMut: true,
      status: 13,
      output: 'Error: Temporal properties were violated.',
    }).ok,
    true,
  );
  assert.equal(
    classifyTlcResult({
      isMut: true,
      status: 150,
      output: 'Parsing or semantic analysis failed.',
    }).ok,
    false,
  );
  assert.equal(
    classifyTlcResult({
      isMut: true,
      status: 0,
      output: 'Model checking completed. No error has been found.',
    }).ok,
    false,
  );
});

test('discoverTlaChecks finds all runtime baselines and Mut cfgs with valid pin metadata', () => {
  assert.equal(TLA_TOOLS_VERSION, 'v1.7.4');
  assert.match(TLA_TOOLS_SHA256, /^[0-9a-f]{64}$/);
  const checks = discoverTlaChecks(join(ROOT, 'docs/tla/runtime'));
  const baselines = checks.filter((c) => !c.isMut);
  const muts = checks.filter((c) => c.isMut);
  assert.ok(baselines.length >= 22, `expected >= 22 baselines, got ${baselines.length}`);
  assert.ok(muts.length >= 40, `expected >= 40 Mut cfgs, got ${muts.length}`);
});
