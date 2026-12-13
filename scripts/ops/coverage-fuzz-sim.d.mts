export declare const SIM_FAULT_KINDS: readonly [
  'server_restart_mid_turn',
  'ws_drop',
  'runner_offline',
  'deploy_mid_task',
  'fake_model_429',
  'fake_model_slow_reply',
];

export declare const DEFAULT_SLO_THRESHOLDS: Readonly<{
  taskSuccessRateMin: number;
  unnamedFailuresMax: number;
  tauriIdleRssMaxMb: number;
  leakSlopeMaxMbPerCycle: number;
}>;

export interface CoverageGateResult {
  total: number;
  covered: number;
  uncovered: string[];
  coveragePct: number;
}

export interface StreamFrame {
  cairnSessionId: string;
  runEpoch: number;
  oarSeq: number;
  payload: unknown;
}

export interface DedupResult {
  accepted: StreamFrame[];
  duplicatesDropped: number;
  lostFrames: number;
}

export interface VirtualEightHourResult {
  seed: number;
  simulatedMs: number;
  tokenRotations: number;
  schedulesFired: number;
  stallsDetectedAndRecovered: number;
  rateLimitResets: number;
  lidSleepParkAndResumes: number;
  falseFails: number;
  orphans: number;
}

export interface LeakSlopeResult {
  samples: number;
  slopeMbPerCycle: number;
  maxMb: number;
  leaking: boolean;
}

export interface ProductionSloResult {
  ok: boolean;
  thresholds: typeof DEFAULT_SLO_THRESHOLDS;
  metrics: {
    taskSuccessRate: number | null;
    unnamedFailures: number;
    tauriIdleRssMb: number | null;
  };
  breaches: Array<{ slo: string; actual: string; threshold: string }>;
}

export interface CoverageFuzzSimReport {
  schema: 'agent-soak-run/1';
  mode: 'coverage-fuzz-sim';
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  seed: number;
  stepsCompleted: number;
  featuresCovered: number;
  featuresTotal: number;
  featureMapCoverage: CoverageGateResult;
  faultsInjected: number;
  faultKindsCovered: string[];
  virtualEightHours: VirtualEightHourResult;
  gate2: {
    falseFails: number;
    lostFrames: number;
    duplicatedFrames: number;
    duplicatesDropped: number;
    orphans: number;
  };
  leakSlope: {
    cycles: number;
    tauriRss: LeakSlopeResult;
    serverHeap: LeakSlopeResult;
  };
  maxTauriIdleRssMb: number;
  verdict: 'pass' | 'fail';
  findings: Array<{ invariant: string; detail: string }>;
}

export declare function evaluateCoverageGate(featureMapPath?: string): CoverageGateResult;
export declare function dedupStreamFrames(frames: readonly StreamFrame[]): DedupResult;
export declare function stepTaskStateMachine(
  current: { state: string; epoch: number },
  action: string,
): { state: string; epoch: number; ignored: boolean };
export declare function simulateVirtualEightHours(options?: {
  seed?: number;
}): VirtualEightHourResult;
export declare function computeLeakSlopeMbPerCycle(
  samplesMb: readonly number[],
  maxSlopeMbPerCycle?: number,
): LeakSlopeResult;
export declare function evaluateProductionSlos(
  summary: {
    taskRuns?: { successRateExcludingStops?: number | null; total?: number; failed?: number };
    topFailures?: Array<{ text?: string; model?: string; count?: number }>;
    agentSoak?: { recent?: Array<{ maxTauriIdleRssMb?: number | null }> };
  },
  thresholds?: typeof DEFAULT_SLO_THRESHOLDS,
): ProductionSloResult;
export declare function formatProductionSloSection(slos: ProductionSloResult): string[];
export declare function runCoverageFuzzSim(options?: {
  featureMapPath?: string;
  resultsPath?: string;
  seed?: number;
  fakes?: unknown;
  leakCycles?: number;
  recordHistory?: boolean;
}): Promise<CoverageFuzzSimReport>;
