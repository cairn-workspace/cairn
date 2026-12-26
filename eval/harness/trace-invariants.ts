import { isAbsolute, relative, resolve, sep } from 'node:path';

export const FORBIDDEN_HOST_STATE_DIRS = ['.gemini', '.claude', '.agents', '.cairn'] as const;

export interface TraceIsolationInput {
  readonly workDir: string;
  readonly hostHome: string;
  readonly traceSeqs: readonly number[];
  readonly touchedPaths: readonly string[];
}

export interface TraceIsolationViolation {
  readonly kind: 'non_monotonic_trace_seq' | 'duplicate_trace_seq' | 'host_state_write';
  readonly detail: string;
}

export interface TraceIsolationResult {
  readonly ok: boolean;
  readonly violations: readonly TraceIsolationViolation[];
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
