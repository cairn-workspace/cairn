import { createCursorRuntime, type Runtime } from '@botiverse/oar';
import {
  type BubRuntime,
  type CybionOptions,
  createBubRuntime,
  createCybionRuntime,
  createDimRuntime,
  createFxRuntime,
  createMiniMaxCodeRuntime,
  createMorphRuntime,
  createOiRuntime,
  createVibeRuntime,
  type FxRuntime,
  type MiniMaxCodeRuntime,
  type OiRuntime,
  type VibeRuntime,
} from '@botiverse/oar/community';
import { createPiRuntime, type PiRuntimeOptions } from '@botiverse/oar/runtimes/pi';

export const cursorRuntime: Runtime = createCursorRuntime({
  execution: 'subprocess',
  sdkModule: '@cursor/sdk',
});

export const morphRuntime: Runtime = createMorphRuntime();
export const dimRuntime: Runtime = createDimRuntime();
export const bubRuntime: Runtime = createBubRuntime();
export const minimaxCodeRuntime: Runtime = createMiniMaxCodeRuntime();
export const fxRuntime: Runtime = createFxRuntime();
export const vibeRuntime: Runtime = createVibeRuntime();
export const oiRuntime: Runtime = createOiRuntime();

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
  type AnswerQuestionOutcome,
  type AnswerQuestionRejectionCode,
  type AvailableInstallation,
  antigravityRuntime,
  bottegaRuntime,
  type CompactionOptions,
  type CompactionOutcome,
  type ContextBreakdown,
  type ContextCategory,
  type ContextItem,
  type ControlOutcome,
  claudeRuntime,
  codebuddyRuntime,
  codexRuntime,
  createCursorRuntime,
  createOpencodeProviderAuth,
  createPiCliProviderAuth,
  createQwenProviderAuth,
  type DeliverMergeInput,
  type DeliverMergeResult,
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
  type InventoryOptions,
  type InventoryResult,
  kimiRuntime,
  type McpServer,
  ModelConfirmationError,
  type ModelRequest,
  museRuntime,
  type OpencodeProviderAuth,
  OpencodeProviderAuthError,
  type OpencodeProviderAuthOptions,
  type OpenStep,
  opencodeRuntime,
  openVoyage,
  type PiCliProviderAuth,
  type PromptOptions,
  type ProviderAuthStatus,
  type QwenProvider,
  type QwenProviderAuth,
  QwenProviderAuthError,
  type QwenProviderAuthOptions,
  type QwenProviderConnectOptions,
  type QwenProviderConnectResult,
  qoderRuntime,
  qwenRuntime,
  type RawEvent,
  type RefusedSessionOptions,
  ResumeCwdError,
  type ResumeCwdReason,
  type Runtime,
  type RuntimeFailureCode,
  RuntimeFailureError,
  type Session,
  type SessionCapabilities,
  type SessionCapabilityDeclaration,
  type SessionFork,
  SessionNotFoundError,
  type SessionOptions,
  SessionUnavailableError,
  type SessionUnavailableReason,
  type SideQuestionOptions,
  type SideQuestionResult,
  type SkillEntry,
  UnsupportedOptionError,
  type UserQuestionAnswer,
  type UserQuestionItem,
  type UserQuestionPrompt,
  type VoyageHeader,
  type VoyageRecorder,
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
  type McpStartupStatus,
  mcpStartupOf,
  observeStalls,
  type StallInfo,
  userQuestionOf,
} from '@botiverse/oar/observe';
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
  type BubRuntime,
  type CybionOptions,
  createBubRuntime,
  createCybionRuntime,
  createDimRuntime,
  createFxRuntime,
  createMiniMaxCodeRuntime,
  createMorphRuntime,
  createOiRuntime,
  createPiRuntime,
  createVibeRuntime,
  type FxRuntime,
  type MiniMaxCodeRuntime,
  type OiRuntime,
  type PiRuntimeOptions,
  type VibeRuntime,
};
