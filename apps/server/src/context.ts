import type { NetworkInterfaceInfo } from 'node:os';
import type { GitIdentity, IceServerConfig, TeamRecord, UserRecord } from '@cairn/shared';
import type { Logger } from 'pino';
import type { Db } from './db/client.js';
import type { ClerkVerifier } from './lib/clerk-auth.js';
import type { AccessVerifier } from './lib/cloudflare-access.js';
import type { ErrorDiagnosticsRing } from './lib/error-diagnostics.js';
import type { FetchLike } from './lib/github.js';
import type { OwnerChannel } from './lib/owner-channel.js';
import type { TailscaleBinaryProbe } from './lib/remote-routes.js';
import type { KeySecretBox } from './lib/secret-box.js';
import type { BtwIsolatedAnswerFn } from './services/btw/btw-side-question.js';
import type { CompactionSummarize } from './services/conversations/compaction-summary.js';
import type { PageThumbnails } from './services/conversations/page-thumbnails.js';
import type { PreviewTokenBook } from './services/conversations/preview-tokens.js';
import type { OarCoordinatorSupervisor } from './services/coordinator/oar-coordinator-supervisor.js';
import type { ImService } from './services/im/core.js';
import type { DnsLookupFn } from './services/integrations/connector-url-safety.js';
import type { GithubConnectionDeviceAttempt } from './services/integrations/github-connection-device.js';
import type { GithubAppRegistration, McpOAuthState } from './services/integrations/mcp-servers.js';
import type { SkillImportFetch } from './services/integrations/skill-import.js';
import type { StreamTicketBook } from './services/machines/browser-session.js';
import type { E2eeRelayBridge } from './services/machines/e2ee-relay-bridge.js';
import type { EnrollmentEntry } from './services/machines/machine-enrollment.js';
import type { MachineWakeHub } from './services/machines/machine-wake-hub.js';
import type { ManualShellGateway } from './services/machines/manual-shell-gateway.js';
import type { DiscoveredLanHost } from './services/machines/mdns.js';
import type { MobileBridgeService } from './services/machines/mobile-bridge-service.js';
import type { RunnerBootstrap } from './services/machines/runner-bootstrap.js';
import type { RunnerUpdateOrchestrator } from './services/machines/runner-update-orchestrator.js';
import type { ServerAccountsManager } from './services/machines/server-host-accounts.js';
import type { VapidKeys } from './services/notifications/push.js';
import type { OarHandoffSummarize } from './services/oar/oar-session-handoff.js';
import type { OarStreamStore } from './services/oar/oar-stream-store.js';
import type {
  McpOAuthRelayFlow,
  OAuthClientConfig,
  OAuthStateEntry,
} from './services/providers/oauth.js';
import type { ProviderCredentialStateMachine } from './services/providers/provider-state-machine.js';
import type { ConversationStreamHub, TeamStreamHub } from './services/system/events.js';
import type { LocalApiController } from './services/system/local-api.js';
import type { ReleaseWatcher } from './services/system/release-watcher.js';
import type { HostUpdateContext } from './services/system/server-version.js';
import type { RemoteTaskAppProxy } from './services/tasks/task-app-preview.js';

export interface ClerkAuthContext {
  publishableKey: string;
  issuer: string;
  verify: ClerkVerifier;
}

export interface RemoteAccessContext {
  environmentId: string;
  listenHost: string;
  listenPort: number;
  signalUrl?: string | null;
  webrtcIceServers?: IceServerConfig[];
  runnerBootstrap?: RunnerBootstrap;
  networkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  tailscaleServeStatus?: () => Promise<string | null>;
  tailscaleBinaryProbe?: () => Promise<TailscaleBinaryProbe>;
  browseLanHosts?: (opts?: {
    timeoutMs?: number;
    selfInstanceId?: string | null;
  }) => Promise<DiscoveredLanHost[]>;
}

export interface AppContext {
  maxRunningHelpers?: number;
  githubAppTokenSocket?: string | null | undefined;
  githubAppIdentity?: GitIdentity | null | undefined;
  remote?: RemoteAccessContext;
  db: Db;
  hub: TeamStreamHub;
  machineHub: MachineWakeHub;
  mobileBridge?: MobileBridgeService;
  proxyRemoteTaskApp?: RemoteTaskAppProxy;
  relayBridge?: E2eeRelayBridge;
  runnerUpdateOrchestrator?: RunnerUpdateOrchestrator;
  convHub?: ConversationStreamHub;
  secretBox: KeySecretBox;
  vapidKeys?: VapidKeys | null;
  pushEndpointHosts?: ReadonlySet<string>;
  user: UserRecord;
  team: TeamRecord;
  im?: ImService;
  pingIntervalMs: number;
  claimHoldMs: number;
  streamTickets: StreamTicketBook;
  previewTokens?: PreviewTokenBook;
  previewOrigin?: string;
  manualShells?: ManualShellGateway;
  enrollments: Map<string, EnrollmentEntry>;
  reposDir: string;
  workspacesDir?: string | undefined;
  attachmentsDir: string;
  pageThumbnails?: PageThumbnails;
  deployRecordPath?: string;
  localApi?: LocalApiController;
  hostUpdate?: HostUpdateContext;
  releaseWatcher?: ReleaseWatcher;
  skillsDir: string;
  skillSourcesPath: string;
  homeDir: string;
  scheduleLocalStop?: () => void;
  dataDir: string;
  oarStreamStore?: OarStreamStore;
  oarCoordinatorSupervisor?: OarCoordinatorSupervisor;
  oarQuestionParkMs?: number;
  serverAccounts?: ServerAccountsManager;
  providerCredentialStateMachine: ProviderCredentialStateMachine;
  /** Test/harness override for the handoff compaction summarizer; production resolves the Coordinator compaction model. */
  oarHandoffSummarize?: OarHandoffSummarize;
  compactionSummarize?: CompactionSummarize;
  btwIsolatedAnswer?: BtwIsolatedAnswerFn;
  skillImportFetch?: SkillImportFetch;
  skillImportTimeoutMs?: number;
  skillTrash?: (path: string) => string;
  runnerPackagesDir?: string;
  webOrigin?: string;
  trustedProxies?: ReadonlySet<string>;
  loopbackOwner?: boolean;
  githubFetch?: FetchLike;
  githubBaseFetch?: FetchLike;
  oauthStates: Map<string, OAuthStateEntry>;
  mcpOAuthRelayFlows?: Map<string, McpOAuthRelayFlow>;
  oauthRelayFetch?: typeof fetch;
  githubConnectionDeviceStates: Map<string, GithubConnectionDeviceAttempt>;
  oauthFetch?: FetchLike;
  providerTestFetch?: typeof fetch;
  providerTestTimeoutMs?: number;
  oauthClient: OAuthClientConfig | null;
  authToken: string | null;
  ownerChannel?: OwnerChannel;
  accessVerifier?: AccessVerifier | null;
  clerkAuth?: ClerkAuthContext | null;
  mcpFetch?: typeof fetch;
  mcpIconFetch?: typeof fetch;
  /** Test/harness resolver for connector DNS checks; production uses the system resolver. */
  mcpDnsLookupFn?: DnsLookupFn;
  composioFetch?: typeof fetch;
  webSearchFetch?: typeof fetch;
  mcpOAuthState: McpOAuthState;
  mcpGithubApp?: GithubAppRegistration;
  logger?: Logger;
  diagnostics?: ErrorDiagnosticsRing;
}
