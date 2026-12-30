import type { OarRuntimeInstallProgress, OarRuntimeInventoryEntry } from '@cairn/shared';

export interface RuntimeInstallProgressTrackerOptions {
  readonly now?: () => number;
  readonly throttleMs?: number;
  readonly onChange?: () => void;
}

export function normalizeOarInstallProgress(raw: unknown): OarRuntimeInstallProgress | null {
  if (raw === null || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const phase = rec.phase;
  if (phase !== 'started' && phase !== 'progress' && phase !== 'completed' && phase !== 'failed') {
    return null;
  }
  const stageIndex =
    typeof rec.stageIndex === 'number' && Number.isFinite(rec.stageIndex)
      ? Math.max(0, Math.trunc(rec.stageIndex))
      : 0;
  const totalStages =
    typeof rec.totalStages === 'number' && Number.isFinite(rec.totalStages)
      ? Math.max(1, Math.trunc(rec.totalStages))
      : 1;
  const rawStep = rec.step;
  const step =
    typeof rawStep === 'string' && rawStep.trim().length > 0
      ? rawStep.trim().slice(0, 128)
      : rawStep !== null &&
          typeof rawStep === 'object' &&
          typeof (rawStep as Record<string, unknown>).kind === 'string'
        ? String((rawStep as Record<string, unknown>).kind).slice(0, 128)
        : 'install';
  const unit =
    rec.unit === 'bytes' || rec.unit === 'packages' || rec.unit === 'percent'
      ? rec.unit
      : undefined;
  const completed =
    typeof rec.completed === 'number' && Number.isFinite(rec.completed) && rec.completed >= 0
      ? rec.completed
      : undefined;
  const total =
    typeof rec.total === 'number' && Number.isFinite(rec.total) && rec.total >= 0
      ? rec.total
      : undefined;
  const message =
    typeof rec.message === 'string' && rec.message.trim().length > 0
      ? rec.message.trim().slice(0, 400)
      : undefined;
  return {
    stageIndex,
    totalStages,
    step,
    phase,
    ...(completed !== undefined ? { completed } : {}),
    ...(total !== undefined ? { total } : {}),
    ...(unit !== undefined ? { unit } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

export class RuntimeInstallProgressTracker {
  private readonly now: () => number;
  private readonly throttleMs: number;
  private readonly onChange?: () => void;
  private readonly states = new Map<string, OarRuntimeInstallProgress>();
  private readonly lastEmittedAt = new Map<string, number>();

  constructor(options?: RuntimeInstallProgressTrackerOptions) {
    this.now = options?.now ?? (() => Date.now());
    this.throttleMs = options?.throttleMs ?? 500;
    this.onChange = options?.onChange;
  }

  recordRaw(runtime: string, raw: unknown): void {
    const normalized = normalizeOarInstallProgress(raw);
    if (normalized !== null) this.record(runtime, normalized);
  }

  recordOutcome(runtime: string, ok: boolean, error?: string): void {
    this.record(runtime, {
      stageIndex: 0,
      totalStages: 1,
      step: 'install',
      phase: ok ? 'completed' : 'failed',
      ...(!ok && error !== undefined ? { message: error.slice(0, 400) } : {}),
    });
  }

  record(runtime: string, progress: OarRuntimeInstallProgress): void {
    const ts = this.now();
    if (progress.phase === 'completed') {
      this.states.delete(runtime);
      this.lastEmittedAt.set(runtime, ts);
      this.onChange?.();
      return;
    }
    this.states.set(runtime, progress);
    if (progress.phase === 'failed') {
      this.lastEmittedAt.set(runtime, ts);
      this.onChange?.();
      return;
    }
    const prev = this.lastEmittedAt.get(runtime);
    if (prev === undefined || ts - prev >= this.throttleMs) {
      this.lastEmittedAt.set(runtime, ts);
      this.onChange?.();
    }
  }

  mergeIntoRuntimes(
    runtimes: readonly OarRuntimeInventoryEntry[] | undefined,
  ): OarRuntimeInventoryEntry[] {
    const base = runtimes ? [...runtimes] : [];
    if (this.states.size === 0) return base;
    const seen = new Set<string>();
    const merged = base.map((entry) => {
      const progress = this.states.get(entry.runtime);
      if (progress === undefined) return entry;
      seen.add(entry.runtime);
      return { ...entry, progress };
    });
    const ts = this.now();
    for (const [runtime, progress] of this.states.entries()) {
      if (seen.has(runtime)) continue;
      merged.push({
        runtime: runtime as OarRuntimeInventoryEntry['runtime'],
        installState: 'not_found',
        installable: true,
        authState: 'unknown',
        probedAt: ts,
        progress,
      });
    }
    return merged;
  }
}
