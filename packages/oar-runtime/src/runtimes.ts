import { createCursorRuntime, type Runtime } from '@botiverse/oar';
import { createPiRuntime, type PiRuntimeOptions } from '@botiverse/oar/runtimes/pi';

export const cursorRuntime: Runtime = createCursorRuntime({
  execution: 'subprocess',
  sdkModule: '@cursor/sdk',
});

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
export { createPiRuntime, type PiRuntimeOptions };
