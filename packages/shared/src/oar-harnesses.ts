import type { HarnessRuntime } from './records/stream.js';

export type OarManagedHarnessRuntime = Exclude<HarnessRuntime, 'acp'>;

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
    cursor: Object.freeze({
      id: 'cursor',
      label: 'Cursor',
      cliCommand: null,
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    kimi: Object.freeze({
      id: 'kimi',
      label: 'Kimi',
      cliCommand: 'kimi',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    grok: Object.freeze({
      id: 'grok',
      label: 'Grok',
      cliCommand: 'grok',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    qwen: Object.freeze({
      id: 'qwen',
      label: 'Qwen',
      cliCommand: 'qwen',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    qoder: Object.freeze({
      id: 'qoder',
      label: 'Qoder',
      cliCommand: 'qodercli',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    codebuddy: Object.freeze({
      id: 'codebuddy',
      label: 'CodeBuddy',
      cliCommand: 'codebuddy',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    factory: Object.freeze({
      id: 'factory',
      label: 'Factory',
      cliCommand: 'droid',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    bottega: Object.freeze({
      id: 'bottega',
      label: 'Bottega',
      cliCommand: null,
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    dsh: Object.freeze({
      id: 'dsh',
      label: 'DSH',
      cliCommand: 'dsh',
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
  OAR_HARNESS_CATALOG.cursor,
  OAR_HARNESS_CATALOG.kimi,
  OAR_HARNESS_CATALOG.grok,
  OAR_HARNESS_CATALOG.qwen,
  OAR_HARNESS_CATALOG.qoder,
  OAR_HARNESS_CATALOG.codebuddy,
  OAR_HARNESS_CATALOG.factory,
  OAR_HARNESS_CATALOG.bottega,
  OAR_HARNESS_CATALOG.dsh,
]);

export function isHarnessRuntime(value: string | null | undefined): value is HarnessRuntime {
  return value !== null && value !== undefined && Object.hasOwn(OAR_HARNESS_CATALOG, value);
}

export function getOarHarnessDescriptor(runtime: HarnessRuntime): OarHarnessDescriptor {
  return OAR_HARNESS_CATALOG[runtime];
}
