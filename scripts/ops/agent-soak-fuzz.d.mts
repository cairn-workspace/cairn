export declare const DEFAULT_FEATURE_MAP_PATH: string;
export declare const DEFAULT_TAURI_IDLE_RSS_LIMIT_MB: number;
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
  webRoutes: string[];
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
  blankScreen: boolean;
  unhandledError: { source: string; message: string } | null;
  stuckTask: { taskId: string; waitMs: number; reason: string | null } | null;
  messageAnomaly: { kind: string; clientMessageId?: string } | null;
  tauriIdleRssMb: number | null;
  serverHeapMb: number;
  detail?: string;
}

export interface SoakFinding {
  invariant: string;
  step: number;
  detail: string;
  reproCommand: string;
}

export interface SoakReport {
  schema: 'agent-soak-run/1';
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
  maxTauriIdleRssMb: number | null;
  verdict: 'pass' | 'fail';
  findings: SoakFinding[];
}

export interface RunSoakOptions {
  featureMapPath?: string;
  resultsPath?: string;
  seed?: number;
  durationMs?: number;
  maxSteps?: number;
  faultEverySteps?: number;
  targetUrl?: string | null;
  authToken?: string | null;
  runners?: string[];
  executeStep?: (ctx: SoakStepContext) => Promise<SoakStepOutcome>;
  recordHistory?: boolean;
}

export declare function runSoakSession(options?: RunSoakOptions): Promise<SoakReport>;
