import type { HarnessDriftEntry, OarRuntimeInventoryEntry } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import type { MachineRow } from '../src/fixtures/records.js';
import { translate } from '../src/i18n/translate.js';
import {
  ALIGN_GRACE_MS,
  agentToolCatalog,
  agentToolSpread,
  agentToolSummaries,
  alignmentLabel,
  machineAlignment,
} from '../src/resources/machine-alignment.js';

const t = (source: string, vars?: Record<string, string | number>) =>
  translate('zh', {}, source, vars);
const NOW = 1_800_000_000_000;

function inv(
  runtime: OarRuntimeInventoryEntry['runtime'],
  version: string,
  installState: OarRuntimeInventoryEntry['installState'] = 'available',
): OarRuntimeInventoryEntry {
  return { runtime, installState, version, installable: true, authState: 'logged_in', probedAt: NOW };
}

function drift(
  runtime: HarnessDriftEntry['runtime'],
  desiredVersion: string,
  reportedVersion: string,
  desiredUpdatedAt: number,
): HarnessDriftEntry {
  return {
    runtime,
    desiredVersion,
    reportedVersion,
    desiredUpdatedAt,
    status: desiredVersion === reportedVersion ? 'matched' : 'version_mismatch',
  };
}

function runner(
  id: string,
  runtimes: OarRuntimeInventoryEntry[],
  harnessDrift: HarnessDriftEntry[] | undefined,
  extra: Partial<MachineRow> = {},
): MachineRow {
  return {
    id,
    displayName: id,
    registeredName: id,
    online: true,
    capabilities: { mcpServers: [], skills: [], runtimes } as MachineRow['capabilities'],
    ...(harnessDrift !== undefined ? { harnessDrift } : {}),
    ...extra,
  };
}

describe('machineAlignment', () => {
  it('reads a runner matching every pin as aligned', () => {
    const m = runner('a', [inv('codex', '0.98.0')], [drift('codex', '0.98.0', '0.98.0', NOW)]);
    const alignment = machineAlignment(m, NOW);
    expect(alignment.phase).toBe('aligned');
    expect(alignmentLabel(alignment, t)).toBe('与服务器一致');
  });

  it('keeps a fresh gap as the runner aligning on its own, without a retry', () => {
    const pinAt = NOW - ALIGN_GRACE_MS + 60_000;
    const m = runner('a', [inv('codex', '0.97.1')], [drift('codex', '0.98.0', '0.97.1', pinAt)]);
    expect(machineAlignment(m, NOW).phase).toBe('aligning');
    expect(alignmentLabel(machineAlignment(m, NOW), t)).toBe('正在对齐');
  });

  it('asks for a retry once a gap outlives the grace window', () => {
    const pinAt = NOW - ALIGN_GRACE_MS - 1;
    const m = runner('a', [inv('codex', '0.97.1')], [drift('codex', '0.98.0', '0.97.1', pinAt)]);
    const alignment = machineAlignment(m, NOW);
    expect(alignment.phase).toBe('stalled');
    expect(alignment.gaps[0]?.label).toBe('Codex');
    expect(alignmentLabel(alignment, t)).toBe('1 项与服务器不一致');
  });

  it('asks for a retry at once when the runner reports the install failed', () => {
    const m = runner(
      'a',
      [inv('codex', '0.97.1', 'failed')],
      [drift('codex', '0.98.0', '0.97.1', NOW)],
    );
    expect(machineAlignment(m, NOW).phase).toBe('stalled');
  });

  it('does not ask while the runner is still installing, however old the pin', () => {
    const m = runner(
      'a',
      [inv('codex', '0.97.1', 'installing')],
      [drift('codex', '0.98.0', '0.97.1', NOW - 10 * ALIGN_GRACE_MS)],
    );
    expect(machineAlignment(m, NOW).phase).toBe('aligning');
  });

  it('says nothing for an offline runner or one without pins', () => {
    const offline = runner('a', [], [drift('codex', '0.98.0', '0.97.1', 0)], { online: false });
    expect(machineAlignment(offline, NOW).phase).toBe('offline');
    expect(alignmentLabel(machineAlignment(offline, NOW), t)).toBeNull();
    expect(machineAlignment(runner('b', [], undefined), NOW).phase).toBe('untracked');
  });
});

describe('agentToolSummaries', () => {
  const pinAt = NOW - 2 * ALIGN_GRACE_MS;
  const fleet = [
    runner('a', [inv('claude', '2.1.3'), inv('codex', '0.98.0')], [
      drift('codex', '0.98.0', '0.98.0', pinAt),
    ]),
    runner('b', [inv('claude', '2.1.3'), inv('codex', '0.97.1')], [
      drift('codex', '0.98.0', '0.97.1', pinAt),
    ]),
    runner('c', [inv('claude', '2.1.3')], [drift('codex', '0.98.0', '', pinAt)], {
      online: false,
    }),
  ];

  it('lists each tool once, only the tools in use, with one spread across online runners', () => {
    const tools = agentToolSummaries(fleet);
    expect(tools.map((tool) => tool.key)).toEqual(['harness:claude', 'harness:codex']);
    const [claude, codex] = tools;
    expect(claude && agentToolSpread(claude, t)).toBe('2 台均已安装');
    expect(codex?.version).toBe('0.98.0');
    expect(codex?.pinned).toBe(true);
    expect(codex && agentToolSpread(codex, t)).toBe('1 台不一致');
  });

  it('offers in the catalog only managed tools not yet present', () => {
    const catalog = agentToolCatalog(fleet, null);
    const ids = catalog.harnesses.map((descriptor) => descriptor.id);
    expect(ids).not.toContain('claude');
    expect(ids).not.toContain('codex');
    expect(ids).toContain('opencode');
    const scoped = agentToolCatalog(fleet, fleet[2] ?? null);
    expect(scoped.harnesses.map((descriptor) => descriptor.id)).toContain('codex');
  });
});
