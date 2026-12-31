import { linkedSignal, signal } from "nsh";
import { githubUpdatePermissionsUrlOf } from "../lib/request-error";

export type FallibleOutcome<T = void> =
  | { ok: true; value?: T; message?: string }
  | { ok: false; error: string; updatePermissionsUrl?: string | null };

export interface FallibleRunOptions<K extends string = string> {
  key?: K;
  fallbackError?: string;
  successMessage?: string;
  formatError?: (err: unknown) => string;
}

export interface FallibleAction<K extends string = string> {
  readonly pending: () => boolean;
  readonly pendingKey: () => K | null;
  readonly succeeded: () => boolean;
  readonly successMessage: () => string | null;
  readonly clearSuccess: () => void;
  readonly error: () => string | null;
  readonly updatePermissionsUrl: () => string | null;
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
  const updatePermissionsUrl = options?.resetOn
    ? linkedSignal<string | null>(() => {
        options.resetOn?.();
        return null;
      })
    : signal<string | null>(null);
  const success = options?.resetOn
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
  const succeeded = () => success() !== null;
  const successMessage = () => {
    const msg = success();
    return msg !== null && msg.length > 0 ? msg : null;
  };
  const clearSuccess = () => success.set(null);
  const clearError = () => {
    failure.set(null);
    updatePermissionsUrl.set(null);
  };
  const setError = (message: string | null) => {
    if (message !== null) success.set(null);
    failure.set(message);
    if (message === null) updatePermissionsUrl.set(null);
  };

  const run = async <T = void>(
    work: () => Promise<FallibleOutcome<T> | void>,
    runOptions?: FallibleRunOptions<K>,
  ): Promise<boolean> => {
    if (activeKey() !== null) return false;
    failure.set(null);
    updatePermissionsUrl.set(null);
    success.set(null);
    activeKey.set(runOptions?.key ?? DEFAULT_ACTION_KEY);
    try {
      const outcome = await work();
      if (isFallibleOutcome(outcome) && !outcome.ok) {
        failure.set(outcome.error || runOptions?.fallbackError || "");
        updatePermissionsUrl.set(outcome.updatePermissionsUrl ?? null);
        return false;
      }
      const message =
        isFallibleOutcome(outcome) && outcome.ok
          ? (outcome.message ?? runOptions?.successMessage ?? "")
          : (runOptions?.successMessage ?? "");
      success.set(message);
      return true;
    } catch (err) {
      const message = runOptions?.formatError
        ? runOptions.formatError(err)
        : err instanceof Error
          ? err.message
          : String(err);
      failure.set(message || runOptions?.fallbackError || "");
      updatePermissionsUrl.set(githubUpdatePermissionsUrlOf(err));
      return false;
    } finally {
      activeKey.set(null);
    }
  };

  return {
    pending,
    pendingKey,
    succeeded,
    successMessage,
    clearSuccess,
    error: () => failure(),
    updatePermissionsUrl: () => updatePermissionsUrl(),
    clearError,
    setError,
    run,
  };
}
