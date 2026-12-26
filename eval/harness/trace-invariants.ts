import { isAbsolute, relative, resolve, sep } from 'node:path';

export const FORBIDDEN_HOST_STATE_DIRS = ['.gemini', '.claude', '.agents', '.cairn'] as const;

export const ISOLATED_ENV_PATH_KEYS = [
  'HOME',
  'CAIRN_HOME',
  'XDG_CONFIG_HOME',
  'CLAUDE_CONFIG_DIR',
  'GEMINI_CLI_HOME',
] as const;

export interface TraceIsolationInput {
  readonly workDir: string;
  readonly hostHome: string;
  readonly traceSeqs: readonly number[];
  readonly touchedPaths: readonly string[];
}

export interface TraceIsolationViolation {
  readonly kind:
    | 'non_monotonic_trace_seq'
    | 'duplicate_trace_seq'
    | 'host_state_write'
    | 'missing_stage';
  readonly detail: string;
}

export interface TraceIsolationResult {
  readonly ok: boolean;
  readonly violations: readonly TraceIsolationViolation[];
}

export interface EvalChainTraceSummary {
  readonly ok: boolean;
  readonly stages: readonly string[];
  readonly traceCount: number;
  readonly hostHomeClean: boolean;
  readonly violations: readonly string[];
}

export interface TraceSeqRecord {
  readonly runEpoch?: number;
  readonly oarSeq?: number;
  readonly seq?: number;
}

function isInsideDir(target: string, root: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

export function checkEvalTraceAndIsolationInvariants(
  input: TraceIsolationInput,
): TraceIsolationResult {
  const violations: TraceIsolationViolation[] = [];
  const workRoot = resolve(input.workDir);
  const homeRoot = resolve(input.hostHome);

  let prev: number | undefined;
  const seen = new Set<number>();
  for (let i = 0; i < input.traceSeqs.length; i += 1) {
    const seq = input.traceSeqs[i] as number;
    if (!Number.isFinite(seq) || !Number.isInteger(seq)) {
      violations.push({
        kind: 'non_monotonic_trace_seq',
        detail: `traceSeqs[${i}]=${String(seq)} is not an integer`,
      });
      continue;
    }
    if (seen.has(seq)) {
      violations.push({
        kind: 'duplicate_trace_seq',
        detail: `traceSeqs[${i}]=${seq} duplicates an earlier sequence number`,
      });
    } else if (prev !== undefined && seq <= prev) {
      violations.push({
        kind: 'non_monotonic_trace_seq',
        detail: `traceSeqs[${i}]=${seq} did not increase after ${prev}`,
      });
    }
    seen.add(seq);
    prev = seq;
  }

  for (const rawPath of input.touchedPaths) {
    if (typeof rawPath !== 'string' || rawPath.trim() === '') continue;
    const absPath = resolve(workRoot, rawPath);
    if (isInsideDir(absPath, workRoot)) continue;

    for (const stateDir of FORBIDDEN_HOST_STATE_DIRS) {
      const forbiddenRoot = resolve(homeRoot, stateDir);
      if (isInsideDir(absPath, forbiddenRoot)) {
        violations.push({
          kind: 'host_state_write',
          detail: `${absPath} writes into host state directory ${forbiddenRoot} outside workDir ${workRoot}`,
        });
        break;
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

export function assertEvalTraceAndIsolationInvariants(input: TraceIsolationInput): void {
  const result = checkEvalTraceAndIsolationInvariants(input);
  if (!result.ok) {
    const summary = result.violations.map((v) => `${v.kind}: ${v.detail}`).join('; ');
    throw new Error(`Eval trace/isolation invariant violation: ${summary}`);
  }
}

export function validateEpochTraceSeqs(records: readonly TraceSeqRecord[]): {
  readonly ok: boolean;
  readonly traceCount: number;
  readonly violations: readonly TraceIsolationViolation[];
} {
  const byEpoch = new Map<number, number[]>();
  let traceCount = 0;
  for (const rec of records) {
    const seq = rec.oarSeq ?? rec.seq;
    if (seq === undefined) continue;
    const epoch = rec.runEpoch ?? 0;
    const list = byEpoch.get(epoch);
    if (list) list.push(seq);
    else byEpoch.set(epoch, [seq]);
    traceCount += 1;
  }
  const violations: TraceIsolationViolation[] = [];
  for (const [epoch, seqs] of byEpoch) {
    const res = checkEvalTraceAndIsolationInvariants({
      workDir: '/',
      hostHome: '/__unused__',
      traceSeqs: seqs,
      touchedPaths: [],
    });
    for (const v of res.violations) {
      violations.push({ kind: v.kind, detail: `epoch=${epoch} ${v.detail}` });
    }
  }
  return { ok: violations.length === 0, traceCount, violations };
}

export interface EvalChainMonitorOptions {
  readonly workDir: string;
  readonly hostHome: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface EvalChainMonitor {
  recordStage(stage: string): void;
  recordTouchedPath(path: string): void;
  recordStreamRecords(records: readonly TraceSeqRecord[]): void;
  finalizeAndAssert(opts: {
    readonly requiredStages: readonly string[];
    readonly strict?: boolean;
  }): EvalChainTraceSummary;
}

export function createEvalChainMonitor(options: EvalChainMonitorOptions): EvalChainMonitor {
  const stages: string[] = [];
  const stageSet = new Set<string>();
  const touchedPaths: string[] = [];
  const streamRecords: TraceSeqRecord[] = [];

  if (options.env) {
    for (const key of ISOLATED_ENV_PATH_KEYS) {
      const value = options.env[key];
      if (typeof value === 'string' && value.trim() !== '') {
        touchedPaths.push(value.trim());
      }
    }
  }

  return {
    recordStage(stage: string) {
      if (!stageSet.has(stage)) {
        stageSet.add(stage);
        stages.push(stage);
      }
    },
    recordTouchedPath(path: string) {
      if (typeof path === 'string' && path.trim() !== '') {
        touchedPaths.push(path);
      }
    },
    recordStreamRecords(records: readonly TraceSeqRecord[]) {
      for (const rec of records) streamRecords.push(rec);
    },
    finalizeAndAssert(opts): EvalChainTraceSummary {
      const violations: string[] = [];
      for (const req of opts.requiredStages) {
        if (!stageSet.has(req)) {
          violations.push(`missing_stage: ${req}`);
        }
      }
      const seqCheck = validateEpochTraceSeqs(streamRecords);
      for (const v of seqCheck.violations) {
        violations.push(`${v.kind}: ${v.detail}`);
      }
      const isoCheck = checkEvalTraceAndIsolationInvariants({
        workDir: options.workDir,
        hostHome: options.hostHome,
        traceSeqs: [],
        touchedPaths,
      });
      const hostHomeClean = isoCheck.ok;
      for (const v of isoCheck.violations) {
        violations.push(`${v.kind}: ${v.detail}`);
      }
      const summary: EvalChainTraceSummary = {
        ok: violations.length === 0,
        stages: [...stages],
        traceCount: seqCheck.traceCount,
        hostHomeClean,
        violations,
      };
      if (opts.strict === true && !summary.ok) {
        throw new Error(`Eval chain trace violation: ${violations.join('; ')}`);
      }
      return summary;
    },
  };
}
