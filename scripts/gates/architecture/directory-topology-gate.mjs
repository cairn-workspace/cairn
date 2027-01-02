#!/usr/bin/env node
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const TOPOLOGY_PATH = path.join(import.meta.dirname, 'directory-topology.json');
const ROOT_TEST_RE = /\.test\.tsx?$/i;

export function loadTopology(topologyPath = TOPOLOGY_PATH) {
  return JSON.parse(readFileSync(topologyPath, 'utf8'));
}

export function validateTopologySchema(topology) {
  const errors = [];
  if (topology?.schemaVersion !== '1.0.0' || topology?.status !== 'FROZEN') {
    errors.push('directory-topology.json must declare schemaVersion 1.0.0 and status FROZEN');
  }
  const roles = topology?.duneSlots?.roleSlot?.exactFiles ?? [];
  const expectedRoles = ['coordinator.ts', 'worker.ts', 'side-chat.ts', 'oneshot.ts'];
  if (roles.length !== expectedRoles.length || expectedRoles.some((r) => !roles.includes(r))) {
    errors.push('roleSlot.exactFiles must declare the exact 4 Dune roles');
  }
  const harnessFields = topology?.duneSlots?.harnessSlot?.requiredFields ?? [];
  if (!harnessFields.includes('listModels')) {
    errors.push('harnessSlot.requiredFields must include listModels');
  }
  const serverTargets = topology?.slices?.server?.targetDirs ?? [];
  for (const required of ['accounts', 'system', 'state']) {
    if (!serverTargets.includes(required)) {
      errors.push(`server slice targetDirs must include ${required}/`);
    }
  }
  if (!topology?.slices || Object.keys(topology.slices).length === 0) {
    errors.push('directory-topology.json must define at least one slice');
  }
  return errors;
}

export function scanSliceState(repoRoot, sliceSpec) {
  const rootAbs = path.join(repoRoot, sliceSpec.root);
  if (!existsSync(rootAbs)) {
    return { unplacedRootFiles: [], legacyDirs: [] };
  }
  const entries = readdirSync(rootAbs, { withFileTypes: true });
  if (sliceSpec.mode === 'root-tests') {
    const unplacedRootFiles = entries
      .filter((e) => e.isFile() && ROOT_TEST_RE.test(e.name))
      .map((e) => e.name)
      .sort();
    return { unplacedRootFiles, legacyDirs: [] };
  }
  const allowedRoot = new Set(sliceSpec.allowedRootFiles ?? []);
  const targetDirs = new Set(sliceSpec.targetDirs ?? []);
  const unplacedRootFiles = entries
    .filter((e) => e.isFile() && !allowedRoot.has(e.name))
    .map((e) => e.name)
    .sort();
  const legacyDirs = entries
    .filter((e) => e.isDirectory() && !targetDirs.has(e.name))
    .map((e) => e.name)
    .sort();
  return { unplacedRootFiles, legacyDirs };
}

export function evaluateSlice(sliceName, sliceSpec, actual, ratchet) {
  const violations = [];
  if (!ratchet || typeof ratchet !== 'object') {
    return [`[${sliceName}] missing ratchet file: ${sliceSpec.ratchetFile}`];
  }
  const baselineFiles = Array.isArray(ratchet.unplacedRootFiles) ? ratchet.unplacedRootFiles : [];
  const baselineDirs = Array.isArray(ratchet.legacyDirs) ? ratchet.legacyDirs : [];
  const baselineFileSet = new Set(baselineFiles);
  const baselineDirSet = new Set(baselineDirs);

  if (ratchet.locked === true) {
    if (baselineFiles.length > 0 || baselineDirs.length > 0) {
      violations.push(
        `[${sliceName}] locked ratchet must have empty legacy sets (files=${baselineFiles.length}, dirs=${baselineDirs.length})`,
      );
    }
    if (actual.unplacedRootFiles.length > 0) {
      violations.push(
        `[${sliceName}] locked slice has unplaced root files: ${actual.unplacedRootFiles.join(', ')} (target: ${sliceSpec.targetDirs.join(', ')})`,
      );
    }
    if (actual.legacyDirs.length > 0) {
      violations.push(
        `[${sliceName}] locked slice has unregistered dirs: ${actual.legacyDirs.join(', ')} (allowed: ${sliceSpec.targetDirs.join(', ')})`,
      );
    }
    return violations;
  }

  const newFiles = actual.unplacedRootFiles.filter((f) => !baselineFileSet.has(f));
  const newDirs = actual.legacyDirs.filter((d) => !baselineDirSet.has(d));
  if (newFiles.length > 0) {
    violations.push(
      `[${sliceName}] new unplaced root files not in ratchet: ${newFiles.join(', ')} (target buckets: ${sliceSpec.targetDirs.join(', ')})`,
    );
  }
  if (newDirs.length > 0) {
    violations.push(
      `[${sliceName}] new unregistered directories not in ratchet: ${newDirs.join(', ')} (target buckets: ${sliceSpec.targetDirs.join(', ')})`,
    );
  }
  return violations;
}

export function writeSliceRatchet(repoRoot, sliceName, sliceSpec, { lockIfClean = false } = {}) {
  const actual = scanSliceState(repoRoot, sliceSpec);
  const ratchetPath = path.join(repoRoot, sliceSpec.ratchetFile);
  mkdirSync(path.dirname(ratchetPath), { recursive: true });
  const isClean = actual.unplacedRootFiles.length === 0 && actual.legacyDirs.length === 0;
  const payload = {
    slice: sliceName,
    issue: sliceSpec.issue,
    root: sliceSpec.root,
    locked: Boolean(lockIfClean && isClean),
    unplacedRootFiles: actual.unplacedRootFiles,
    legacyDirs: actual.legacyDirs,
  };
  writeFileSync(ratchetPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return payload;
}

export function evaluateRoleSlotDisk(repoRoot, topology) {
  const roleSlot = topology?.duneSlots?.roleSlot;
  if (!roleSlot?.directory || !Array.isArray(roleSlot.exactFiles)) {
    return ['[roleSlot] missing duneSlots.roleSlot.directory or exactFiles'];
  }
  const roleDirRel = roleSlot.directory;
  const roleDirAbs = path.join(repoRoot, roleDirRel);
  if (!existsSync(roleDirAbs)) {
    return [`[roleSlot] missing directory: ${roleDirRel}`];
  }
  const actualFiles = readdirSync(roleDirAbs, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.ts'))
    .map((e) => e.name)
    .sort();
  const expectedFiles = [...roleSlot.exactFiles].sort();
  if (
    actualFiles.length !== expectedFiles.length ||
    actualFiles.some((file, idx) => file !== expectedFiles[idx])
  ) {
    return [
      `[roleSlot] files on disk (${actualFiles.join(', ')}) do not match exactFiles (${expectedFiles.join(', ')})`,
    ];
  }
  return [];
}

export function runDirectoryTopologyGate({
  repoRoot = REPO_ROOT,
  topologyPath = path.join(repoRoot, 'scripts/gates/architecture/directory-topology.json'),
} = {}) {
  const topology = loadTopology(topologyPath);
  const violations = [
    ...validateTopologySchema(topology),
    ...evaluateRoleSlotDisk(repoRoot, topology),
  ];
  const summary = [];

  for (const [sliceName, sliceSpec] of Object.entries(topology.slices ?? {})) {
    const ratchetPath = path.join(repoRoot, sliceSpec.ratchetFile);
    const ratchet = existsSync(ratchetPath) ? JSON.parse(readFileSync(ratchetPath, 'utf8')) : null;
    const actual = scanSliceState(repoRoot, sliceSpec);
    violations.push(...evaluateSlice(sliceName, sliceSpec, actual, ratchet));
    summary.push({
      slice: sliceName,
      locked: Boolean(ratchet?.locked),
      unplacedRootFiles: actual.unplacedRootFiles.length,
      legacyDirs: actual.legacyDirs.length,
    });
  }

  return { ok: violations.length === 0, violations, summary };
}

const isMain =
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(path.resolve(process.argv[1]));

if (isMain) {
  const args = process.argv.slice(2);
  const writeAll = args.includes('--write-all-ratchets');
  const writeIdx = args.indexOf('--write-ratchet');
  const lockIfClean = args.includes('--lock-if-clean');
  const topology = loadTopology(TOPOLOGY_PATH);

  if (writeAll) {
    for (const [name, spec] of Object.entries(topology.slices)) {
      const payload = writeSliceRatchet(REPO_ROOT, name, spec, { lockIfClean });
      console.log(
        `[directory-topology-gate] wrote ${spec.ratchetFile} (files=${payload.unplacedRootFiles.length}, dirs=${payload.legacyDirs.length}, locked=${payload.locked})`,
      );
    }
    process.exit(0);
  }
  if (writeIdx !== -1 && args[writeIdx + 1]) {
    const target = args[writeIdx + 1];
    const spec = topology.slices[target];
    if (!spec) {
      console.error(`[directory-topology-gate] unknown slice: ${target}`);
      process.exit(2);
    }
    const payload = writeSliceRatchet(REPO_ROOT, target, spec, { lockIfClean });
    console.log(
      `[directory-topology-gate] wrote ${spec.ratchetFile} (files=${payload.unplacedRootFiles.length}, dirs=${payload.legacyDirs.length}, locked=${payload.locked})`,
    );
    process.exit(0);
  }

  const res = runDirectoryTopologyGate();
  if (!res.ok) {
    for (const v of res.violations) console.error(`[directory-topology-gate] FAIL: ${v}`);
    process.exit(1);
  }
  const stats = res.summary
    .map((s) => `${s.slice}(f=${s.unplacedRootFiles},d=${s.legacyDirs},locked=${s.locked})`)
    .join(' ');
  console.log(`[directory-topology-gate] PASS: ${stats}`);
}
