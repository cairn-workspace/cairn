import type { SubagentsOptions } from '@botiverse/oar/agents';
import {
  type Runtime,
  UnsupportedOptionError,
  VERIFIER_READONLY_TOOLS,
  verifierDisallowedToolsForRuntime,
} from '@cairn/oar-runtime';
import type { HarnessRuntime } from '@cairn/shared';
import {
  type CallHelperInput,
  type HelperSpawnOptions,
  type HelperWorkspaceMode,
  SHARED_READONLY_ENV_KEY,
  SHARED_READONLY_HELPER_CONSTRAINT,
} from './types.js';

export function isRejectedSendResult(
  result: unknown,
): result is { readonly kind: 'rejected'; readonly code?: string; readonly reason?: string } {
  return (
    typeof result === 'object' &&
    result !== null &&
    (result as { readonly kind?: unknown }).kind === 'rejected'
  );
}

export function wrapRuntimesForReadOnlyHelpers(
  innerRuntimes: NonNullable<SubagentsOptions['runtimes']>,
  envForRuntime?: (runtime: string) => Readonly<Record<string, string>> | undefined,
): NonNullable<SubagentsOptions['runtimes']> {
  return {
    get(id: string): Runtime | undefined {
      const inner = innerRuntimes.get(id);
      if (inner === undefined) return undefined;
      const wrapped: Runtime = {
        ...inner,
        async session(installation, sessionOpts) {
          const rawEnv = sessionOpts.env;
          const isSharedReadOnly = rawEnv?.[SHARED_READONLY_ENV_KEY] === '1';
          const runtimeEnv = envForRuntime?.(id);
          const cleanedEnv: Record<string, string | null> | undefined =
            rawEnv !== undefined || runtimeEnv !== undefined
              ? { ...runtimeEnv, ...rawEnv }
              : undefined;
          if (cleanedEnv !== undefined) {
            delete cleanedEnv[SHARED_READONLY_ENV_KEY];
          }
          const baseOpts = {
            ...sessionOpts,
            ...(cleanedEnv !== undefined ? { env: cleanedEnv } : {}),
          };
          if (!isSharedReadOnly) {
            return inner.session(installation, baseOpts);
          }
          const plan = verifierDisallowedToolsForRuntime(
            id as HarnessRuntime,
            VERIFIER_READONLY_TOOLS,
            true,
          );
          if (plan.disallowedTools === undefined || plan.disallowedTools.length === 0) {
            return inner.session(installation, baseOpts);
          }
          try {
            return await inner.session(installation, {
              ...baseOpts,
              disallowedTools: plan.disallowedTools,
            });
          } catch (error) {
            if (error instanceof UnsupportedOptionError && error.option === 'disallowedTools') {
              return inner.session(installation, baseOpts);
            }
            throw error;
          }
        },
      };
      return wrapped;
    },
  };
}

export function buildHelperSpawnOptions(params: {
  readonly input: CallHelperInput;
  readonly workspaceMode: HelperWorkspaceMode;
  readonly targetCwd: string;
  readonly depth: number;
  readonly parentSessionId: string;
  readonly nameOverride?: string;
}): HelperSpawnOptions {
  const { input, workspaceMode, targetCwd, depth, parentSessionId, nameOverride } = params;
  const disallowedPlan =
    workspaceMode === 'shared'
      ? verifierDisallowedToolsForRuntime(
          input.runtime as HarnessRuntime,
          VERIFIER_READONLY_TOOLS,
          true,
        )
      : undefined;
  const effectiveTask =
    workspaceMode === 'shared'
      ? `${SHARED_READONLY_HELPER_CONSTRAINT}\n\n${input.task}`
      : input.task;
  const resolvedName = nameOverride ?? input.name;
  return {
    runtime: input.runtime,
    task: effectiveTask,
    cwd: targetCwd,
    env: {
      CAIRN_HELPER_DEPTH: String(depth + 1),
      CAIRN_PARENT_SESSION_ID: parentSessionId,
      ...(workspaceMode === 'shared' ? { [SHARED_READONLY_ENV_KEY]: '1' } : {}),
    },
    ...(disallowedPlan?.disallowedTools !== undefined
      ? { disallowedTools: disallowedPlan.disallowedTools }
      : {}),
    ...(resolvedName !== undefined ? { name: resolvedName } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.effort !== undefined ? { effort: input.effort } : {}),
  };
}
