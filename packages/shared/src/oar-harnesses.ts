import type { HarnessRuntime } from './records/stream.js';

export interface OarHarnessDescriptor {
  readonly id: HarnessRuntime;
  readonly label: string;
  readonly cliCommand: string | null;
  readonly executionEnvironment: 'host-local';
  readonly isolatesConfigDir: false;
  readonly supportsModelSelection: boolean;
}

export const OAR_HARNESS_CATALOG: Readonly<Record<HarnessRuntime, OarHarnessDescriptor>> =
  Object.freeze({
    claude: Object.freeze({
      id: 'claude',
      label: 'Claude Code',
      cliCommand: 'claude',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    codex: Object.freeze({
      id: 'codex',
      label: 'Codex',
      cliCommand: 'codex',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    antigravity: Object.freeze({
      id: 'antigravity',
      label: 'Antigravity',
      cliCommand: 'antigravity',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    devin: Object.freeze({
      id: 'devin',
      label: 'Devin',
      cliCommand: 'devin',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    opencode: Object.freeze({
      id: 'opencode',
      label: 'OpenCode',
      cliCommand: 'opencode',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    pi: Object.freeze({
      id: 'pi',
      label: 'Pi',
      cliCommand: null,
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    acp: Object.freeze({
      id: 'acp',
      label: 'ACP',
      cliCommand: null,
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: false,
    }),
  });

export const OAR_MANAGED_HARNESSES: readonly OarHarnessDescriptor[] = Object.freeze([
  OAR_HARNESS_CATALOG.claude,
  OAR_HARNESS_CATALOG.codex,
  OAR_HARNESS_CATALOG.antigravity,
  OAR_HARNESS_CATALOG.devin,
  OAR_HARNESS_CATALOG.opencode,
  OAR_HARNESS_CATALOG.pi,
]);

export function getOarHarnessDescriptor(runtime: HarnessRuntime): OarHarnessDescriptor {
  return OAR_HARNESS_CATALOG[runtime];
}
