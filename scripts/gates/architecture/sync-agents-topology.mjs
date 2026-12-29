#!/usr/bin/env node
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTopology } from './directory-topology-gate.mjs';

const TOPOLOGY_PATH = path.join(import.meta.dirname, 'directory-topology.json');
export const BEGIN_MARKER = '<!-- BEGIN:DIRECTORY-TOPOLOGY -->';
export const END_MARKER = '<!-- END:DIRECTORY-TOPOLOGY -->';

export function renderTopologyMarkdown(topology) {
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

export function syncTopologyFile(targetFile, { topologyPath = TOPOLOGY_PATH, check = false } = {}) {
  const topology = loadTopology(topologyPath);
  const rendered = renderTopologyMarkdown(topology);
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
  const targetIdx = args.indexOf('--target');
  const targetFile = targetIdx !== -1 ? args[targetIdx + 1] : null;
  if (!targetFile) {
    process.stdout.write(renderTopologyMarkdown(loadTopology(TOPOLOGY_PATH)));
    process.exit(0);
  }
  const result = syncTopologyFile(path.resolve(targetFile), { check });
  if (!result.ok) {
    console.error(
      `[sync-agents-topology] FAIL: ${targetFile} is out of sync with directory-topology.json`,
    );
    process.exit(1);
  }
  console.log(`[sync-agents-topology] PASS: ${targetFile} (changed=${result.changed})`);
}
