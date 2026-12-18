import type { NetworkInterfaceInfo } from 'node:os';
import type { GitIdentity, IceServerConfig, TeamRecord, UserRecord } from '@cairn/shared';
import type { Logger } from 'pino';
import type { Db } from './db/client.js';
import type { ClerkVerifier } from './lib/clerk-auth.js';
import type { AccessVerifier } from './lib/cloudflare-access.js';
import type { FetchLike } from './lib/github.js';
import type { OwnerChannel } from './lib/owner-channel.js';
import type { TailscaleBinaryProbe } from './lib/remote-routes.js';
import type { KeySecretBox } from './lib/secret-box.js';

import type { StreamTicketBook } from './services/browser-session.js';
import type { CompactionSummarize } from './services/compaction-summary.js';
import type { DnsLookupFn } from './services/connector-url-safety.js';
import type { ConversationStreamHub, TeamStreamHub } from './services/events.js';
import type { GithubConnectionDeviceAttempt } from './services/github-connection-device.js';
import type { ImService } from './services/im/core.js';
import type { LocalApiController } from './services/local-api.js';
import type { EnrollmentEntry } from './services/machine-enrollment.js';
import type { MachineWakeHub } from './services/machine-wake-hub.js';
import type { ManualShellGateway } from './services/manual-shell-gateway.js';
import type { GithubAppRegistration, McpOAuthState } from './services/mcp-servers.js';
import type { DiscoveredLanHost } from './services/mdns.js';
import type { OarCoordinatorSupervisor } from './services/oar-coordinator-supervisor.js';
import type { OarHandoffSummarize } from './services/oar-session-handoff.js';
import type { OarStreamStore } from './services/oar-stream-store.js';
import type { McpOAuthRelayFlow, OAuthClientConfig, OAuthStateEntry } from './services/oauth.js';
import type { PageThumbnails } from './services/page-thumbnails.js';
import type { PreviewTokenBook } from './services/preview-tokens.js';
import type { ProviderCredentialStateMachine } from './services/provider-state-machine.js';
import type { VapidKeys } from './services/push.js';
import type { ReleaseWatcher } from './services/release-watcher.js';
import type { RunnerBootstrap } from './services/runner-bootstrap.js';
import type { ServerAccountsManager } from './services/server-host-accounts.js';
import type { HostUpdateContext } from './services/server-version.js';
import type { SkillImportFetch } from './services/skill-import.js';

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
  githubAppTokenSocket?: string | null | undefined;
  githubAppIdentity?: GitIdentity | null | undefined;
  remote?: RemoteAccessContext;
  db: Db;
  hub: TeamStreamHub;
  machineHub: MachineWakeHub;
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
  skillImportFetch?: SkillImportFetch;
  skillImportTimeoutMs?: number;
  skillTrash?: (path: string) => string;
  webDir?: string | null;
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
  mcpConfigPath: string;
  mcpFetch?: typeof fetch;
  /** Test/harness resolver for connector DNS checks; production uses the system resolver. */
  mcpDnsLookupFn?: DnsLookupFn;
  composioFetch?: typeof fetch;
  mcpOAuthState: McpOAuthState;
  mcpGithubApp?: GithubAppRegistration;
  logger?: Logger;
}
