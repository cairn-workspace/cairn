import type { SubagentsOptions } from '@cairn/oar-runtime';
import {
  getRoleProfile,
  type Runtime,
  resolveRuntimeToolPolicy,
  UnsupportedOptionError,
} from '@cairn/oar-runtime';
import type { HarnessRuntime } from '@cairn/shared';
import { resolveRustSccacheEnv } from '../../../workspace/rust-sccache.js';
import { type HelperMcpMountConfig, startHelperMcpBridge } from './mcp-mount.js';
import {
  type CallHelperInput,
  DEFAULT_HELPER_WORKSPACE_MODE,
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
  helperMcp?: HelperMcpMountConfig,
  onHelperMcpCleanup?: (cleanup: () => Promise<void> | void) => void,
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
          const helperDepth = Number(rawEnv?.CAIRN_HELPER_DEPTH ?? '1');
          const runtimeEnv = envForRuntime?.(id);
          const cleanedEnv: Record<string, string | null> | undefined =
            rawEnv !== undefined || runtimeEnv !== undefined
              ? { ...runtimeEnv, ...rawEnv }
              : undefined;
          if (cleanedEnv !== undefined) {
            delete cleanedEnv[SHARED_READONLY_ENV_KEY];
          }
          const mounted =
            helperMcp !== undefined && helperDepth === 1
              ? await startHelperMcpBridge({
                  runtime: id as HarnessRuntime,
                  workspaceMode: isSharedReadOnly ? 'shared' : DEFAULT_HELPER_WORKSPACE_MODE,
                  tools: helperMcp.getTools(),
                  directory: helperMcp.directory,
                  runnerCommand: helperMcp.runnerCommand,
                  ...(helperMcp.runnerArgs !== undefined
                    ? { runnerArgs: helperMcp.runnerArgs }
                    : {}),
                  ...(helperMcp.secretNames !== undefined
                    ? { secretNames: helperMcp.secretNames }
                    : {}),
                  ...(helperMcp.forceStdioBridge !== undefined
                    ? { forceStdioBridge: helperMcp.forceStdioBridge }
                    : {}),
                })
              : undefined;
          if (mounted !== undefined) {
            onHelperMcpCleanup?.(mounted.close);
          }
          const rustSccacheEnv = resolveRustSccacheEnv({
            ...(sessionOpts.cwd !== undefined ? { cwd: sessionOpts.cwd } : {}),
            dispatchedEnv: cleanedEnv,
          });
          const baseMergedEnv: Record<string, string | null> | undefined =
            mounted !== undefined && Object.keys(mounted.extraEnv).length > 0
              ? { ...cleanedEnv, ...mounted.extraEnv }
              : cleanedEnv;
          const mergedEnv: Record<string, string | null> | undefined =
            Object.keys(rustSccacheEnv).length > 0
              ? { ...baseMergedEnv, ...rustSccacheEnv }
              : baseMergedEnv;
          const { disallowedTools: inheritedDisallowedTools, ...sessionOptsWithoutDisallowed } =
            sessionOpts;
          const baseOpts = {
            ...sessionOptsWithoutDisallowed,
            ...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
            ...(mounted !== undefined
              ? { mcpServers: [...(sessionOpts.mcpServers ?? []), mounted.server] }
              : {}),
          };
          const openWithCleanup = async (opts: typeof baseOpts) => {
            try {
              return await inner.session(installation, opts);
            } catch (error) {
              if (mounted !== undefined) await mounted.close().catch(() => {});
              throw error;
            }
          };
          const policy = resolveRuntimeToolPolicy(
            id as HarnessRuntime,
            getRoleProfile('helper'),
            inheritedDisallowedTools,
            true,
            { readOnly: isSharedReadOnly },
          );
          if (
            policy.sessionDisallowedTools === undefined ||
            policy.sessionDisallowedTools.length === 0
          ) {
            return openWithCleanup(baseOpts);
          }
          try {
            return await inner.session(installation, {
              ...baseOpts,
              disallowedTools: [...policy.sessionDisallowedTools],
            });
          } catch (error) {
            if (
              policy.allowRefusedDisallowedTools &&
              error instanceof UnsupportedOptionError &&
              error.option === 'disallowedTools'
            ) {
              return openWithCleanup(baseOpts);
            }
            if (mounted !== undefined) await mounted.close().catch(() => {});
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
  const policy = resolveRuntimeToolPolicy(
    input.runtime as HarnessRuntime,
    getRoleProfile('helper'),
    undefined,
    true,
    { readOnly: workspaceMode === 'shared' },
  );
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
    ...(policy.sessionDisallowedTools !== undefined
      ? { disallowedTools: [...policy.sessionDisallowedTools] }
      : {}),
    ...(resolvedName !== undefined ? { name: resolvedName } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.effort !== undefined ? { effort: input.effort } : {}),
  };
}
