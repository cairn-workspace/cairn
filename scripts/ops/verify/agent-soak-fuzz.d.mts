export declare const DEFAULT_MEMORY_GROWTH_RATIO_LIMIT: number;
export declare const DEFAULT_DURATION_MS: number;
export declare const FAULT_KINDS: readonly [
  'rate_limit_429',
  'runner_offline',
  'network_drop',
  'server_restart',
  'deploy_mid_task',
];

export type SoakFaultKind = (typeof FAULT_KINDS)[number];

export interface FeatureModelEntry {
  id: string;
  name: string;
  category: string;
  apiRoutes: string[];
  reach: string[];
  fakeDeps: string[];
  covered: boolean;
}

export interface FuzzPayload {
  kind: 'unicode_cjk_emoji' | 'long_text' | 'attachment_burst' | 'rapid_concurrent';
  text: string;
  attachments: Array<{ name: string; mimeType: string; sizeBytes: number }>;
  concurrency: number;
}

export interface SoakStepContext {
  step: number;
  feature: FeatureModelEntry;
  fuzz: FuzzPayload;
  fault: SoakFaultKind | null;
  runner: string;
  targetUrl: string | null;
  authToken: string | null;
}

export interface SoakStepOutcome {
  ok: boolean;
  unhandledError: { source: string; message: string } | null;
  stuckTask: { taskId: string; waitMs: number; reason: string | null } | null;
  messageAnomaly: { kind: string; clientMessageId?: string } | null;
  orphanProcesses?: Array<{ pid: number; source?: string; command?: string }>;
  serverRssMb?: number | null;
  serverHeapMb: number;
  detail?: string | null;
}

export interface SoakFinding {
  invariant: string;
  step: number;
  detail: string;
  reproCommand: string;
}

export interface SoakReport {
  schema: 'agent-soak-run/1';
  mode: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  seed: number;
  runners: string[];
  stepsCompleted: number;
  featuresCovered: number;
  featuresTotal: number;
  faultsInjected: number;
  faultKindsCovered: SoakFaultKind[];
  maxServerRssMb?: number | null;
  serverRssBaselineMb?: number | null;
  serverRssEndingMb?: number | null;
  serverRssGrowthRatio?: number | null;
  orphanCount?: number;
  stuckTaskCount?: number;
  crashCount?: number;
  verdict: 'pass' | 'fail';
  findings: SoakFinding[];
}

export interface RunSoakOptions {
  resultsPath?: string;
  seed?: number;
  durationMs?: number;
  maxSteps?: number;
  faultEverySteps?: number;
  targetUrl?: string | null;
  homeDir?: string | null;
  serverPid?: number | null;
  verifyStack?: boolean;
  repoRoot?: string;
  artifactDir?: string | null;
  authToken?: string | null;
  runners?: string[];
  executeStep?: (ctx: SoakStepContext) => Promise<SoakStepOutcome>;
  recordHistory?: boolean;
  syncIssues?: boolean;
  dryRun?: boolean;
  repo?: string;
  issueClient?: unknown;
}

export declare function runSoakSession(options?: RunSoakOptions): Promise<SoakReport>;
