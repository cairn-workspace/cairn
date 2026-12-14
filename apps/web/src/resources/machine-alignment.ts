import {
  ACP_PUBLIC_REGISTRY_PRESETS,
  type AcpPublicRegistryPreset,
  type HarnessDriftEntry,
  type HarnessRuntime,
  MANAGED_UPDATE_RUNTIMES,
  type MachineCapabilities,
  type ManagedUpdateRuntime,
  OAR_HARNESS_CATALOG,
  OAR_MANAGED_HARNESSES,
  type OarHarnessDescriptor,
  type OarRuntimeInventoryEntry,
} from '@cairn/shared';
import type { MachineRow } from '../fixtures/records.js';
import type { TFunc } from '../i18n/translate.js';

export const ALIGN_GRACE_MS = 10 * 60_000;

export type AlignmentPhase = 'untracked' | 'aligned' | 'aligning' | 'stalled' | 'offline';

export interface AlignmentGap {
  runtime: HarnessRuntime;
  label: string;
  desiredVersion: string;
  reportedVersion?: string;
  status: Exclude<HarnessDriftEntry['status'], 'matched'>;
  stalled: boolean;
}

export interface MachineAlignment {
  phase: AlignmentPhase;
  gaps: AlignmentGap[];
}

const AUTO_UPDATE_BUSY = new Set(['downloading', 'waiting-idle', 'swapping']);

export function machineCapabilitiesOf(machine: MachineRow): MachineCapabilities | null {
  return (machine.capabilities as MachineCapabilities | null | undefined) ?? null;
}

export function isMachineOnline(machine: MachineRow): boolean {
  return machine.online !== false;
}

function inventoryEntry(
  capabilities: MachineCapabilities | null,
  runtime: HarnessRuntime,
): OarRuntimeInventoryEntry | undefined {
  return capabilities?.runtimes?.find((entry) => entry.runtime === runtime);
}

function gapStalled(
  entry: HarnessDriftEntry,
  capabilities: MachineCapabilities | null,
  now: number,
): boolean {
  const reported = inventoryEntry(capabilities, entry.runtime);
  if (reported?.installState === 'failed') return true;
  if (reported?.installState === 'installing') return false;
  const autoUpdate = capabilities?.runnerAutoUpdate?.state;
  if (autoUpdate !== undefined && AUTO_UPDATE_BUSY.has(autoUpdate)) return false;
  if (entry.desiredUpdatedAt === undefined) return true;
  return now - entry.desiredUpdatedAt >= ALIGN_GRACE_MS;
}

/** The runner's standing against the server's pinned harness versions: the server pushes the pins and the runner
 *  reconciles on its own, so a gap only asks for a person once it failed or outlived `ALIGN_GRACE_MS`. */
export function machineAlignment(machine: MachineRow, now: number): MachineAlignment {
  const capabilities = machineCapabilitiesOf(machine);
  const entries = machine.harnessDrift ?? [];
  const gaps: AlignmentGap[] = entries.flatMap((entry) =>
    entry.status === 'matched'
      ? []
      : [
          {
            runtime: entry.runtime,
            label: OAR_HARNESS_CATALOG[entry.runtime]?.label ?? entry.runtime,
            desiredVersion: entry.desiredVersion,
            ...(entry.reportedVersion !== undefined
              ? { reportedVersion: entry.reportedVersion }
              : {}),
            status: entry.status,
            stalled: gapStalled(entry, capabilities, now),
          },
        ],
  );
  if (!isMachineOnline(machine)) return { phase: 'offline', gaps };
  if (entries.length === 0) return { phase: 'untracked', gaps };
  if (gaps.length === 0) return { phase: 'aligned', gaps };
  return { phase: gaps.some((gap) => gap.stalled) ? 'stalled' : 'aligning', gaps };
}

export function alignmentLabel(alignment: MachineAlignment, t: TFunc): string | null {
  if (alignment.phase === 'aligned') return t('与服务器一致');
  if (alignment.phase === 'aligning') return t('正在对齐');
  if (alignment.phase === 'stalled') {
    return t('{n} 项与服务器不一致', { n: alignment.gaps.length });
  }
  return null;
}

export function gapVersions(gap: AlignmentGap, t: TFunc): string {
  if (gap.status === 'missing') return t('未安装 → v{desired}', { desired: gap.desiredVersion });
  return `v${gap.reportedVersion ?? '?'} → v${gap.desiredVersion}`;
}

export interface AgentToolSummary {
  key: string;
  kind: 'harness' | 'acp';
  label: string;
  runtime?: HarnessRuntime;
  version?: string;
  pinned: boolean;
  installedOn: number;
  driftOn: number;
  onlineCount: number;
}

function installedVersion(entry: OarRuntimeInventoryEntry | undefined): string | undefined {
  if (entry?.installState !== 'available') return undefined;
  return entry.verifiedVersion ?? entry.version;
}

export function agentToolSummaries(machines: readonly MachineRow[]): AgentToolSummary[] {
  const online = machines.filter(isMachineOnline);
  const harnessRows: AgentToolSummary[] = [];
  for (const descriptor of OAR_MANAGED_HARNESSES) {
    const runtime = descriptor.id;
    const pin = machines
      .flatMap((machine) => machine.harnessDrift ?? [])
      .find((entry) => entry.runtime === runtime);
    const installedVersions = online
      .map((machine) => installedVersion(inventoryEntry(machineCapabilitiesOf(machine), runtime)))
      .filter((version): version is string => version !== undefined);
    const anyInstalled = machines.some(
      (machine) =>
        installedVersion(inventoryEntry(machineCapabilitiesOf(machine), runtime)) !== undefined,
    );
    if (pin === undefined && !anyInstalled) continue;
    const distinct = new Set(installedVersions);
    const version = pin?.desiredVersion ?? (distinct.size === 1 ? [...distinct][0] : undefined);
    harnessRows.push({
      key: `harness:${runtime}`,
      kind: 'harness',
      label: descriptor.label,
      runtime,
      ...(version !== undefined ? { version } : {}),
      pinned: pin !== undefined,
      installedOn: installedVersions.length,
      driftOn: online.filter((machine) =>
        (machine.harnessDrift ?? []).some(
          (entry) => entry.runtime === runtime && entry.status !== 'matched',
        ),
      ).length,
      onlineCount: online.length,
    });
  }
  const acpNames = new Map<string, string>();
  for (const machine of machines) {
    for (const agent of machineCapabilitiesOf(machine)?.acp?.agents ?? []) {
      if (!acpNames.has(agent.id)) acpNames.set(agent.id, agent.name);
    }
  }
  const acpRows: AgentToolSummary[] = [...acpNames].map(([id, name]) => ({
    key: `acp:${id}`,
    kind: 'acp',
    label: name,
    pinned: false,
    installedOn: online.filter((machine) =>
      (machineCapabilitiesOf(machine)?.acp?.agents ?? []).some((agent) => agent.id === id),
    ).length,
    driftOn: 0,
    onlineCount: online.length,
  }));
  return [...harnessRows, ...acpRows];
}

export function agentToolSpread(tool: AgentToolSummary, t: TFunc): string {
  if (tool.driftOn > 0) return t('{n} 台不一致', { n: tool.driftOn });
  if (tool.kind === 'acp') {
    return t('{added}/{total} 台已添加', { added: tool.installedOn, total: tool.onlineCount });
  }
  if (tool.onlineCount > 0 && tool.installedOn === tool.onlineCount) {
    return t('{n} 台均已安装', { n: tool.installedOn });
  }
  return t('{installed}/{total} 台已安装', {
    installed: tool.installedOn,
    total: tool.onlineCount,
  });
}

const MANAGED = new Set<string>(MANAGED_UPDATE_RUNTIMES);

export function isManagedRuntime(
  runtime: HarnessRuntime,
): runtime is HarnessRuntime & ManagedUpdateRuntime {
  return MANAGED.has(runtime);
}

export interface ToolCatalog {
  harnesses: OarHarnessDescriptor[];
  acpPresets: AcpPublicRegistryPreset[];
}

export function agentToolCatalog(
  machines: readonly MachineRow[],
  scope: MachineRow | null,
): ToolCatalog {
  const present = new Set<string>();
  const acpPresent = new Set<string>();
  if (scope === null) {
    for (const tool of agentToolSummaries(machines)) {
      if (tool.kind === 'harness' && tool.runtime !== undefined) present.add(tool.runtime);
    }
    for (const machine of machines) {
      for (const agent of machineCapabilitiesOf(machine)?.acp?.agents ?? []) {
        acpPresent.add(agent.id);
      }
    }
  } else {
    const capabilities = machineCapabilitiesOf(scope);
    for (const entry of capabilities?.runtimes ?? []) {
      if (entry.installState === 'available' || entry.installState === 'installing') {
        present.add(entry.runtime);
      }
    }
    for (const agent of capabilities?.acp?.agents ?? []) acpPresent.add(agent.id);
  }
  return {
    harnesses: OAR_MANAGED_HARNESSES.filter(
      (descriptor) => isManagedRuntime(descriptor.id) && !present.has(descriptor.id),
    ),
    acpPresets: ACP_PUBLIC_REGISTRY_PRESETS.filter((preset) => !acpPresent.has(preset.id)),
  };
}

export function installStatusLabel(entry: OarRuntimeInventoryEntry | undefined, t: TFunc): string {
  if (entry === undefined) return t('未探测');
  if (entry.installState === 'available') {
    return entry.version ? t('已安装 v{version}', { version: entry.version }) : t('已安装');
  }
  if (entry.installState === 'not_found') return t('未安装');
  if (entry.installState === 'installing') return t('安装中');
  if (entry.installState === 'unsupported') return t('不支持');
  return t('探测失败');
}

export function authStatusLabel(entry: OarRuntimeInventoryEntry | undefined, t: TFunc): string {
  if (entry === undefined) return t('状态未知');
  if (entry.authState === 'logged_in') {
    return entry.accountLabel
      ? t('已登录（{account}）', { account: entry.accountLabel })
      : t('已登录');
  }
  if (entry.authState === 'logged_out') return t('未登录');
  if (entry.authState === 'unsupported') return t('无需登录');
  return t('登录未知');
}

export function machineInventory(machine: MachineRow): OarRuntimeInventoryEntry[] {
  return machineCapabilitiesOf(machine)?.runtimes ?? [];
}
