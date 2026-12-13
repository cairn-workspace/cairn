import { createCursorRuntime, type Runtime } from '@botiverse/oar';
import {
  type CybionOptions,
  createCybionRuntime,
  createDimRuntime,
  createMorphRuntime,
} from '@botiverse/oar/community';
import { createPiRuntime, type PiRuntimeOptions } from '@botiverse/oar/runtimes/pi';

export const cursorRuntime: Runtime = createCursorRuntime({
  execution: 'subprocess',
  sdkModule: '@cursor/sdk',
});

export const morphRuntime: Runtime = createMorphRuntime();
export const dimRuntime: Runtime = createDimRuntime();

export function resolveDefaultCybionRuntime(env: NodeJS.ProcessEnv = process.env): Runtime {
  const baseUrl = env.CAIRN_CYBION_BASE_URL?.trim() || env.CYBION_BASE_URL?.trim();
  const apiKey = env.CAIRN_CYBION_API_KEY?.trim() || env.CYBION_API_KEY?.trim();
  if (baseUrl && apiKey) {
    return createCybionRuntime({ baseUrl, apiKey });
  }
  const unconfigured: Pick<Runtime, 'id' | 'installation' | 'session'> = {
    id: 'cybion',
    async installation() {
      return {
        kind: 'unsupported',
        code: 'unsupported_host',
        reason:
          'Cybion requires CAIRN_CYBION_BASE_URL and CAIRN_CYBION_API_KEY (or CYBION_BASE_URL / CYBION_API_KEY)',
      };
    },
    async session() {
      throw new Error(
        'Cybion requires CAIRN_CYBION_BASE_URL and CAIRN_CYBION_API_KEY (or CYBION_BASE_URL / CYBION_API_KEY)',
      );
    },
  };
  return unconfigured as Runtime;
}

export const cybionRuntime: Runtime = resolveDefaultCybionRuntime();

export {
  type AvailableInstallation,
  antigravityRuntime,
  bottegaRuntime,
  type ControlOutcome,
  claudeRuntime,
  codebuddyRuntime,
  codexRuntime,
  createCursorRuntime,
  type DeliverOptions,
  type DeliverResult,
  devinRuntime,
  dshRuntime,
  type FailureClass,
  factoryRuntime,
  grokRuntime,
  type InputImage,
  type InputOptions,
  type InstallationSnapshot,
  kimiRuntime,
  type McpServer,
  ModelConfirmationError,
  opencodeRuntime,
  type PromptOptions,
  qoderRuntime,
  qwenRuntime,
  type RawEvent,
  ResumeCwdError,
  type ResumeCwdReason,
  type Runtime,
  type RuntimeFailureCode,
  RuntimeFailureError,
  type Session,
  type SessionCapabilities,
  SessionNotFoundError,
  type SessionOptions,
  SessionUnavailableError,
  type SessionUnavailableReason,
  UnsupportedOptionError,
} from '@botiverse/oar';
export {
  type HostTool,
  type HostToolContent,
  type HostToolResult,
  type ServedMcpTools,
  type ServeMcpToolsOptions,
  serveMcpTools,
} from '@botiverse/oar/mcp';
export {
  checkSuggestedVersion,
  parseSuggestedVersions,
  SUGGESTED_VERSIONS_URL,
  type SuggestedVersionAdvice,
  type SuggestedVersionEntry,
  type SuggestedVersionsManifest,
  suggestedVersions,
} from '@botiverse/oar/suggested-versions';
export {
  type CybionOptions,
  createCybionRuntime,
  createDimRuntime,
  createMorphRuntime,
  createPiRuntime,
  type PiRuntimeOptions,
};
