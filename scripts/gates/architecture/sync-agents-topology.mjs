#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTopology } from './directory-topology-gate.mjs';

const TOPOLOGY_PATH = path.join(import.meta.dirname, 'directory-topology.json');
const DEFAULT_REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
export const BEGIN_MARKER = '<!-- BEGIN:DIRECTORY-TOPOLOGY -->';
export const END_MARKER = '<!-- END:DIRECTORY-TOPOLOGY -->';

function readJsonOrNull(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid JSON in ${filePath}: ${err.message}`);
  }
}

function sumNumericRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return { total: 0, keys: 0 };
  let total = 0;
  let keys = 0;
  for (const val of Object.values(record)) {
    if (typeof val === 'number' && Number.isFinite(val)) {
      total += val;
      keys += 1;
    } else if (Array.isArray(val)) {
      total += val.length;
      keys += 1;
    }
  }
  return { total, keys };
}

export function collectRatchetCounts(repoRoot = DEFAULT_REPO_ROOT) {
  const rows = [];

  const archDir = path.join(repoRoot, 'scripts/gates/architecture/ratchets');
  if (existsSync(archDir)) {
    const files = readdirSync(archDir)
      .filter((name) => name.endsWith('.json'))
      .sort((a, b) => a.localeCompare(b, 'en'));
    let lockedCount = 0;
    let totalRemaining = 0;
    const unlockedDetails = [];
    for (const file of files) {
      const data = readJsonOrNull(path.join(archDir, file));
      if (!data || typeof data !== 'object') continue;
      const unplaced = Array.isArray(data.unplacedRootFiles) ? data.unplacedRootFiles.length : 0;
      const legacy = Array.isArray(data.legacyDirs) ? data.legacyDirs.length : 0;
      const remaining = unplaced + legacy;
      totalRemaining += remaining;
      if (data.locked === true) {
        lockedCount += 1;
      } else {
        const sliceName = typeof data.slice === 'string' ? data.slice : file.replace(/\.json$/, '');
        unlockedDetails.push(`\`${sliceName}\` (${unplaced} unplaced, ${legacy} legacyDir)`);
      }
    }
    if (files.length > 0) {
      const detail =
        unlockedDetails.length > 0
          ? `${lockedCount}/${files.length} locked; unlocked: ${unlockedDetails.join(', ')}`
          : `${lockedCount}/${files.length} locked`;
      rows.push({
        source: 'scripts/gates/architecture/ratchets/*.json',
        remaining: totalRemaining,
        detail,
      });
    }
  }

  const apiRoute = readJsonOrNull(
    path.join(repoRoot, 'scripts/gates/api-route-ssot-baseline.json'),
  );
  if (apiRoute && typeof apiRoute === 'object') {
    const remaining =
      typeof apiRoute.totalHardcodedApiRoutes === 'number'
        ? apiRoute.totalHardcodedApiRoutes
        : sumNumericRecord(apiRoute.files).total;
    rows.push({
      source: 'scripts/gates/api-route-ssot-baseline.json',
      remaining,
      detail: `${remaining} hardcoded routes`,
    });
  }

  const duneSlot = readJsonOrNull(path.join(repoRoot, 'scripts/gates/dune-slot-ratchet.json'));
  if (duneSlot && typeof duneSlot === 'object') {
    const count = Array.isArray(duneSlot.exceptions) ? duneSlot.exceptions.length : 0;
    const maxExceptions = typeof duneSlot.maxExceptions === 'number' ? duneSlot.maxExceptions : 0;
    rows.push({
      source: 'scripts/gates/dune-slot-ratchet.json',
      remaining: count,
      detail: `${count} exceptions (max ${maxExceptions})`,
    });
  }

  const nshMotion = readJsonOrNull(path.join(repoRoot, 'scripts/gates/nsh-motion-baseline.json'));
  if (nshMotion && typeof nshMotion === 'object') {
    const { total, keys } = sumNumericRecord(nshMotion.files);
    rows.push({
      source: 'scripts/gates/nsh-motion-baseline.json',
      remaining: total,
      detail: `${keys} files`,
    });
  }

  const nshReachable = readJsonOrNull(
    path.join(repoRoot, 'scripts/gates/nsh-reachable-baseline.json'),
  );
  if (Array.isArray(nshReachable)) {
    rows.push({
      source: 'scripts/gates/nsh-reachable-baseline.json',
      remaining: nshReachable.length,
      detail: `${nshReachable.length} entries`,
    });
  }

  const nshUiSsot = readJsonOrNull(path.join(repoRoot, 'scripts/gates/nsh-ui-ssot-baseline.json'));
  if (nshUiSsot && typeof nshUiSsot === 'object') {
    const { total, keys } = sumNumericRecord(nshUiSsot.files);
    rows.push({
      source: 'scripts/gates/nsh-ui-ssot-baseline.json',
      remaining: total,
      detail: `${keys} files`,
    });
  }

  const parity = readJsonOrNull(path.join(repoRoot, 'scripts/gates/platform-parity-ratchet.json'));
  if (parity && typeof parity === 'object') {
    const ts = sumNumericRecord(parity.ts).total;
    const rust = sumNumericRecord(parity.rust).total;
    rows.push({
      source: 'scripts/gates/platform-parity-ratchet.json',
      remaining: ts + rust,
      detail: `ts=${ts}, rust=${rust}`,
    });
  }

  const typeEscape = readJsonOrNull(path.join(repoRoot, 'scripts/gates/type-escape-baseline.json'));
  if (typeEscape && typeof typeEscape === 'object') {
    const asUnknownAs = typeof typeEscape.asUnknownAs === 'number' ? typeEscape.asUnknownAs : 0;
    const asAny = typeof typeEscape.asAny === 'number' ? typeEscape.asAny : 0;
    const biomeIgnore = typeof typeEscape.biomeIgnore === 'number' ? typeEscape.biomeIgnore : 0;
    rows.push({
      source: 'scripts/gates/type-escape-baseline.json',
      remaining: asUnknownAs + asAny + biomeIgnore,
      detail: `asUnknownAs=${asUnknownAs}, asAny=${asAny}, biomeIgnore=${biomeIgnore}`,
    });
  }

  return rows;
}

export function renderRatchetCountsMarkdown(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return '';
  const lines = [
    '',
    '### Live Ratchet & Baseline Counts',
    '',
    '| Source | Remaining | Detail |',
    '|---|---:|---|',
  ];
  for (const row of rows) {
    lines.push(`| \`${row.source}\` | ${row.remaining} | ${row.detail} |`);
  }
  return lines.join('\n');
}

export function renderTopologyMarkdown(topology, { repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const lines = [
    `| Slice | Root | Target Buckets | Root Cap | Ratchet | Responsibility |`,
    `|---|---|---|---|---|---|`,
  ];
  for (const [sliceName, spec] of Object.entries(topology.slices ?? {})) {
    const buckets = (spec.targetDirs ?? []).map((d) => `\`${d}/\``).join(', ');
    lines.push(
      `| \`${sliceName}\` (#${spec.issue}) | \`${spec.root}\` | ${buckets} | ${spec.maxRootFiles} | \`${spec.ratchetFile}\` | ${spec.responsibility} |`,
    );
  }
  const harnessFields = (topology.duneSlots?.harnessSlot?.requiredFields ?? []).join(', ');
  const roles = (topology.duneSlots?.roleSlot?.exactFiles ?? []).join(', ');
  lines.push('');
  lines.push(
    `- **Dune Slots (v${topology.schemaVersion} ${topology.status})**: \`defineTool\` (${topology.duneSlots?.toolSlot?.directory}), \`RoleProfile\` (${roles}), \`defineHarness\` (${harnessFields}), single-writer \`${topology.duneSlots?.stateSingleWriterSlot?.directory}/<entity>/{index.ts,internal/}\`.`,
  );
  const ratchetSection = renderRatchetCountsMarkdown(collectRatchetCounts(repoRoot));
  if (ratchetSection) {
    lines.push(ratchetSection);
  }
  return `${lines.join('\n')}\n`;
}

export function applyTopologyToDocument(docText, rendered) {
  const startIdx = docText.indexOf(BEGIN_MARKER);
  const endIdx = docText.indexOf(END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    throw new Error(`Missing ${BEGIN_MARKER} ... ${END_MARKER} markers`);
  }
  const before = docText.slice(0, startIdx + BEGIN_MARKER.length);
  const after = docText.slice(endIdx);
  return `${before}\n${rendered}${after}`;
}

export function syncTopologyFile(
  targetFile,
  { topologyPath = TOPOLOGY_PATH, repoRoot = DEFAULT_REPO_ROOT, check = false } = {},
) {
  const topology = loadTopology(topologyPath);
  const rendered = renderTopologyMarkdown(topology, { repoRoot });
  const current = readFileSync(targetFile, 'utf8');
  const next = applyTopologyToDocument(current, rendered);
  if (check) {
    return { ok: current === next, changed: current !== next };
  }
  if (current !== next) {
    writeFileSync(targetFile, next, 'utf8');
  }
  return { ok: true, changed: current !== next };
}

const isMain =
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(path.resolve(process.argv[1]));

if (isMain) {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const write = args.includes('--write');
  const targetIdx = args.indexOf('--target');
  const explicitTarget = targetIdx !== -1 ? args[targetIdx + 1] : null;
  const targetFile =
    explicitTarget ?? (check || write ? path.join(DEFAULT_REPO_ROOT, 'ARCHITECTURE.md') : null);
  if (!targetFile) {
    process.stdout.write(renderTopologyMarkdown(loadTopology(TOPOLOGY_PATH)));
    process.exit(0);
  }
  const result = syncTopologyFile(path.resolve(targetFile), { check });
  if (!result.ok) {
    console.error(
      `[sync-agents-topology] FAIL: ${targetFile} is out of sync with directory-topology.json / ratchet baselines (run \`node scripts/gates/architecture/sync-agents-topology.mjs --write\`)`,
    );
    process.exit(1);
  }
  console.log(`[sync-agents-topology] PASS: ${targetFile} (changed=${result.changed})`);
}
