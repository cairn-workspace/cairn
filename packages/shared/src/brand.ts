import { CAIRN_HEADERS } from './protocol/headers.js';

export const BRAND_SLOTS = {
  cliCommandName: { todosDev: 'tds', replacement: 'cairn' },
  runnerCommandName: { todosDev: 'tds', replacement: 'cairn-runner' },
  envPrefix: { todosDev: 'TDS_', replacement: 'CAIRN_' },
  homeDir: { todosDev: '~/.tds', replacement: '~/.cairn' },
  workspacesDir: {
    todosDev: '~/.tds/workspaces/<conversationId>',
    replacement: '~/.cairn/workspaces/<conversationId>',
  },
  branchPrefix: { todosDev: 'tds/conv-', replacement: 'cairn/conv-' },
  apiKeyPrefix: { todosDev: 'tds_<48hex>', replacement: 'cairn_<48hex>' },
  machineToken: { todosDev: '64hex（无前缀）', replacement: '保持（非品牌槽）' },
  gitHostDomain: { todosDev: 'git.todos.dev', replacement: '本地主机名代位' },
  remoteMcpPath: { todosDev: '/api/mcp', replacement: '保持（形状无品牌）' },
  cliPackageName: {
    todosDev: '@todos-dev/cli',
    replacement: '@xiechimon/cairn-cli（npm 公发，06 册 W2-D1）',
  },
  deepLinkScheme: { todosDev: 'tds://', replacement: 'cairn://' },
  firstTouchCookie: { todosDev: 'tds_ft', replacement: 'cairn_ft' },
  localStoragePrefix: {
    todosDev: 'tds- / tds.（约 15 键，见 protocol/client-state.ts）',
    replacement: 'cairn- / cairn. 同形替换',
  },
  daemonLog: { todosDev: '~/.tds/daemon.log', replacement: '~/.cairn/daemon.log' },
  sessionCookie: { todosDev: 'tds_session', replacement: 'cairn_session' },
  manifestName: {
    todosDev: 'Todos（manifest name/short_name/apple-mobile-web-app-title）',
    replacement: 'Cairn',
  },
} as const;

export const BRAND = {
  cliCommandName: 'cairn',
  runnerCommandName: 'cairn-runner',
  envPrefix: 'CAIRN_',
  homeDirName: '.cairn',
  workspacesDirName: 'workspaces',
  branchPrefix: 'cairn/conv-',
  apiKeyPrefix: 'cairn_',
  remoteMcpPath: '/api/mcp',
  cliPackageName: '@xiechimon/cairn-cli',
  manifestName: 'Cairn',
  sessionCookieName: 'cairn_session',
} as const;

export const ENV_VARS = {
  githubCreateMinIntervalMs: 'CAIRN_GITHUB_CREATE_MIN_INTERVAL_MS',
  githubCreateHourlyCap: 'CAIRN_GITHUB_CREATE_HOURLY_CAP',
  server: 'CAIRN_SERVER',
  apiKey: 'CAIRN_API_KEY',
  team: 'CAIRN_TEAM',
  workspacesDir: 'CAIRN_WORKSPACES_DIR',
  home: 'CAIRN_HOME',
  webDir: 'CAIRN_WEB_DIR',
  githubOauthClientId: 'CAIRN_GITHUB_OAUTH_CLIENT_ID',
  githubOauthClientSecret: 'CAIRN_GITHUB_OAUTH_CLIENT_SECRET',
  token: 'CAIRN_TOKEN',
  password: 'CAIRN_PASSWORD',
  requireToken: 'CAIRN_REQUIRE_TOKEN',
  auth: 'CAIRN_AUTH',
  skillsDir: 'CAIRN_SKILLS_DIR',
  customModelReasoning: 'CAIRN_CUSTOM_MODEL_REASONING',
  piCacheRetention: 'CAIRN_PI_CACHE_RETENTION',
  hookTimeoutMs: 'CAIRN_HOOK_TIMEOUT_MS',
  claudeBin: 'CAIRN_CLAUDE_BIN',
  agentImportHome: 'CAIRN_AGENT_IMPORT_HOME',
  parentPid: 'CAIRN_PARENT_PID',
  ownerChannel: 'CAIRN_OWNER_CHANNEL',
  localApi: 'CAIRN_LOCAL_API',
  localApiPort: 'CAIRN_LOCAL_API_PORT',
  localApiDir: 'CAIRN_LOCAL_API_DIR',
  serverHome: 'CAIRN_SERVER_HOME',
  selfUpdateChild: 'CAIRN_SELF_UPDATE_CHILD',
  selfUpdateAttempt: 'CAIRN_SELF_UPDATE_ATTEMPT',
  selfUpdateTarget: 'CAIRN_SELF_UPDATE_TARGET',
  desktopBundled: 'CAIRN_DESKTOP_BUNDLED',
  updateFeedUrl: 'CAIRN_UPDATE_FEED_URL',
  otelEnvFile: 'CAIRN_OTEL_ENV_FILE',
  otelEndpoint: 'CAIRN_OTEL_ENDPOINT',
  otelHeaders: 'CAIRN_OTEL_HEADERS',
  otelEnvironment: 'CAIRN_OTEL_ENVIRONMENT',
  allowPrivateMcpHosts: 'CAIRN_ALLOW_PRIVATE_MCP_HOSTS',
  daemonLogRedirected: 'CAIRN_DAEMON_LOG_REDIRECTED',
  portBase: 'CAIRN_PORT_BASE',
  portEnd: 'CAIRN_PORT_END',
  portRange: 'CAIRN_PORT_RANGE',
  nativeHomeLink: 'CAIRN_NATIVE_HOME_LINK',
  errorEventLog: 'CAIRN_ERROR_EVENT_LOG',
  mdns: 'CAIRN_MDNS',
  mdnsType: 'CAIRN_MDNS_TYPE',
  mdnsProtocol: 'CAIRN_MDNS_PROTOCOL',
  mdnsFqdnType: 'CAIRN_MDNS_FQDN_TYPE',
  webOrigin: 'CAIRN_WEB_ORIGIN',
  disableExternalConnectors: 'CAIRN_DISABLE_EXTERNAL_CONNECTORS',
  deepLinkScheme: 'CAIRN_DEEP_LINK_SCHEME',
  bootstrap: 'CAIRN_BOOTSTRAP',
  disableDepsTemplate: 'CAIRN_DISABLE_DEPS_TEMPLATE',
  taskTitle: 'CAIRN_TASK_TITLE',
  helperDepth: 'CAIRN_HELPER_DEPTH',
  parentSessionId: 'CAIRN_PARENT_SESSION_ID',
  sharedReadonlyHelper: 'CAIRN_SHARED_READONLY_HELPER',
  gitCredProtocol: 'CAIRN_GIT_CRED_PROTOCOL',
  gitCredHost: 'CAIRN_GIT_CRED_HOST',
  gitCredUsername: 'CAIRN_GIT_CRED_USERNAME',
  gitCredFile: 'CAIRN_GIT_CRED_FILE',
  localServerEntry: 'CAIRN_LOCAL_SERVER_ENTRY',
  localRunnerEntry: 'CAIRN_LOCAL_RUNNER_ENTRY',
} as const;

export const OWNER_CHANNEL_HEADER = CAIRN_HEADERS.ownerChannel;
export const OWNER_CHANNEL_READY = 'cairn-owner-channel-ready';
export const OWNER_CHANNEL_MESSAGE = 'cairn-owner-channel';
export const PAGE_CAPTURE_REQUEST = 'cairn-page-capture';
export const PAGE_CAPTURE_RESULT = 'cairn-page-capture-result';
export const PAGE_CAPTURE_SIZE = { width: 800, height: 600 } as const;
export const PAGE_PREVIEW_CSP =
  "default-src 'none'; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'";

export const API_KEY_PATTERN = /^cairn_[0-9a-f]{48}$/;

export const MACHINE_TOKEN_PATTERN = /^[0-9a-f]{64}$/;

export const DEVICE_ID_PATTERN = /^[0-9a-f]{32}$/;
export const MACHINE_DEVICE_KEY_PATTERN = /^[A-Za-z0-9_-]{40,160}$/;

export function gitHostedRepoPath(teamId: string, repoName: string): string {
  return `/${teamId}/${repoName}`;
}

export const WIP_REF_PREFIX = 'refs/cairn/wip/';

export function conversationBranch(conversationId: string): string {
  return `${BRAND.branchPrefix}${conversationId}`;
}

export function conversationWipRef(conversationId: string): string {
  return `${WIP_REF_PREFIX}${conversationId}`;
}

export const PUBLISHED_PACKAGES = {
  server: { name: '@xiechimon/cairn', command: 'cairn' },
  cli: { name: '@xiechimon/cairn-cli', command: 'cairn-runner' },
} as const;
