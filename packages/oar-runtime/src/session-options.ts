import type { SessionOptions } from '@botiverse/oar';
import type { HarnessRuntime } from '@cairn/shared';
import { sanitizeWorkerEnvironment } from '@cairn/shared/shell-env';

export interface OarWorkerSessionOpenInput {
  readonly cwd: string;
  /**
   * Append-only project context forwarded from the dispatched worker event.
   * OAR workers only ever receive appended context; the base system prompt is
   * never replaced.
   */
  readonly appendSystemPrompt?: string;
  readonly env?: Readonly<Record<string, string | null>>;
  readonly model?: string;
  readonly runtime?: HarnessRuntime;
  readonly userConfiguration?: SessionOptions['userConfiguration'];
}

/**
 * The worker loop's open face: the exact `SessionOptions` an OAR worker opens
 * with. Keeping the shape here makes the dispatch -> machine SSE -> daemon ->
 * runtime path carry `appendSystemPrompt`, `model`, `userConfiguration`, and
 * sanitized `env` in one typed place.
 */
export function oarWorkerSessionOptions(
  input: OarWorkerSessionOpenInput,
  mcpServers: SessionOptions['mcpServers'] | undefined,
): SessionOptions {
  const env = sanitizeWorkerEnvironment(process.env, input.env);
  const userConfiguration =
    input.userConfiguration !== undefined
      ? input.userConfiguration
      : input.runtime === 'claude'
        ? ({ exclude: ['mcp'] } as const)
        : undefined;
  return {
    cwd: input.cwd,
    ...(mcpServers !== undefined && mcpServers.length > 0 ? { mcpServers } : {}),
    ...(input.appendSystemPrompt !== undefined
      ? { appendSystemPrompt: input.appendSystemPrompt }
      : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(userConfiguration !== undefined ? { userConfiguration } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
  };
}

export type OarSessionOpenInput = OarWorkerSessionOpenInput;
export { oarWorkerSessionOptions as oarSessionOptions };
