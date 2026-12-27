import { linkedSignal, signal } from "nsh";

export type FallibleOutcome<T = void> = { ok: true; value?: T } | { ok: false; error: string };

export interface FallibleRunOptions<K extends string = string> {
  key?: K;
  fallbackError?: string;
  formatError?: (err: unknown) => string;
}

export interface FallibleAction<K extends string = string> {
  readonly pending: () => boolean;
  readonly pendingKey: () => K | null;
  readonly error: () => string | null;
  readonly clearError: () => void;
  readonly setError: (message: string | null) => void;
  readonly run: <T = void>(
    work: () => Promise<FallibleOutcome<T> | void>,
    options?: FallibleRunOptions<K>,
  ) => Promise<boolean>;
}

const DEFAULT_ACTION_KEY = "__default__";

function isFallibleOutcome(value: unknown): value is FallibleOutcome<unknown> {
  return typeof value === "object" && value !== null && typeof (value as { ok?: unknown }).ok === "boolean";
}

export function useFallibleAction<K extends string = string>(options?: {
  resetOn?: () => unknown;
}): FallibleAction<K> {
  const activeKey = signal<string | null>(null);
  const failure = options?.resetOn
    ? linkedSignal<string | null>(() => {
        options.resetOn?.();
        return null;
      })
    : signal<string | null>(null);

  const pending = () => activeKey() !== null;
  const pendingKey = () => {
    const key = activeKey();
    return key === null || key === DEFAULT_ACTION_KEY ? null : (key as K);
  };
  const clearError = () => failure.set(null);
  const setError = (message: string | null) => failure.set(message);

  const run = async <T = void>(
    work: () => Promise<FallibleOutcome<T> | void>,
    runOptions?: FallibleRunOptions<K>,
  ): Promise<boolean> => {
    if (activeKey() !== null) return false;
    failure.set(null);
    activeKey.set(runOptions?.key ?? DEFAULT_ACTION_KEY);
    try {
      const outcome = await work();
      if (isFallibleOutcome(outcome) && !outcome.ok) {
        failure.set(outcome.error || runOptions?.fallbackError || "");
        return false;
      }
      return true;
    } catch (err) {
      const message = runOptions?.formatError
        ? runOptions.formatError(err)
        : err instanceof Error
          ? err.message
          : String(err);
      failure.set(message || runOptions?.fallbackError || "");
      return false;
    } finally {
      activeKey.set(null);
    }
  };

  return {
    pending,
    pendingKey,
    error: () => failure(),
    clearError,
    setError,
    run,
  };
}
