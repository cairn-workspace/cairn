import { describe, expect, it } from 'vitest';
import {
  API_KEY_PATTERN,
  BACKEND_RUNTIME_IDS,
  BRAND,
  BRAND_SLOTS,
  CLAIM_BACKOFF_CAP_MS,
  CLI_COMMANDS,
  CONFIG_KINDS,
  capabilitiesResponseSchema,
  DB_TABLES,
  DEVICE_ID_PATTERN,
  ENV_VARS,
  INTERNAL_ONLY_TABLES,
  isBackendRuntimeId,
  JOIN_ONLY_TABLES,
  MACHINE_CUSTOM_TOOLS,
  MACHINE_ENDPOINTS,
  MACHINE_TOKEN_PATTERN,
  MACHINE_WIRE,
  MCP_CAPABILITY_GROUPS,
  MCP_MIN_CLI_VERSION,
  MCP_MIN_CLI_VERSION_GATE_OBSERVED,
  MCP_REGISTRY_BY_NAME,
  MCP_TOOL_REGISTRY,
  MCP_TOOLS_READ,
  MCP_TOOLS_WRITE,
  MEMORY_TOOLS,
  MODEL_SOURCE_RUNTIMES,
  maskApiKey,
  OAR_MANAGED_HARNESSES,
  ORPHAN_WORKTREE_TTL_MS,
  PHASE_VALUES,
  PI_STREAM_EVENTS,
  PUBLISHED_PACKAGES,
  RECORD_SCHEMAS,
  ROUTE_USES,
  remoteToolDefSchema,
  SECRET_BOX_ENVELOPE_VERSION,
  SSE_CHANNELS,
  STEP_LIFECYCLE_LOG_LINES,
  STREAM_TIMEOUTS_MS,
  THINKING_LEVELS,
  WEB_REST_ENDPOINTS,
  WORKER_MEMORY_REMOTE_TOOLS,
} from '../src/index.js';

describe('phase values authoritative single source (02 §4.1, locked)', () => {
  it('is exactly the docs-ordered values', () => {
    expect(PHASE_VALUES).toEqual([
      'todo',
      'queued',
      'planning',
      'confirm',
      'building',
      'needs_input',
      'waiting_merge',
      'done',
      'failed',
      'stopped',
      'closed',
    ]);
  });
});

describe('machine protocol (02 §5, r3 §1.6)', () => {
  it('has the 6 machine-face endpoints', () => {
    expect(MACHINE_ENDPOINTS).toHaveLength(6);
    expect(MACHINE_ENDPOINTS.map((e) => e.path)).toEqual([
      '/api/machine/enroll',
      '/api/machine/enroll/start',
      '/api/machine/enroll/poll',
      '/api/machine/me',
      '/api/machine/presence',
      '/api/machine/stream',
    ]);
  });

  it('pins the observed cadence and retry budgets', () => {
    expect(CLAIM_BACKOFF_CAP_MS).toBe(30_000);
    expect(STREAM_TIMEOUTS_MS).toEqual({
      streamFirstEvent: 300_000,
      streamIdle: 480_000,
      streamBodyTimeout: 540_000,
    });
    expect(ORPHAN_WORKTREE_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('compaction is a stream event, not a model routing slot', () => {
    expect(ROUTE_USES).toEqual(['coordinator']);
    expect(PI_STREAM_EVENTS).toContain('compaction');
  });

  it('pi stream event vocabulary is the 17-item bundle extraction (02 §5.6)', () => {
    expect(PI_STREAM_EVENTS).toHaveLength(17);
    expect(PI_STREAM_EVENTS).toEqual([
      'text_delta',
      'thinking',
      'thinking_delta',
      'toolcall_end',
      'message_update',
      'message_end',
      'message_stop',
      'compaction',
      'compaction_start',
      'compaction_end',
      'auto_retry_start',
      'auto_retry_end',
      'steer',
      'done',
      'error',
      'wake',
      'shutdown',
    ]);
  });

  it('config kinds and machine custom tools (02 §5.6)', () => {
    expect(CONFIG_KINDS).toEqual(['api_key', 'oauth', 'http', 'stdio']);
    expect(MACHINE_CUSTOM_TOOLS).toEqual(['push_branch']);
  });

  it('CLI command face copied verbatim (02 §5.1)', () => {
    expect(CLI_COMMANDS).toEqual([
      'start',
      'stop',
      'restart',
      'logs',
      'logout',
      'status',
      'version',
      'provider',
    ]);
  });

  it('step lifecycle log line templates (02 §5.7)', () => {
    expect(STEP_LIFECYCLE_LOG_LINES).toHaveLength(7);
  });
});

describe('web REST vocabulary (02 §6.1 canonical)', () => {
  const has = (method: string, path: string) =>
    WEB_REST_ENDPOINTS.some((e) => e.method === method && e.path === path);

  it('covers the current GET list', () => {
    for (const [method, path] of [
      ['GET', '/api/user/me'],
      ['GET', '/api/teams'],
      ['GET', '/api/teams/{id}/members'],
      ['GET', '/api/teams/{id}/machines'],
      ['GET', '/api/teams/{id}/providers'],
      ['GET', '/api/teams/{id}/models'],
      ['GET', '/api/teams/{id}/notifications'],
      ['GET', '/api/teams/{id}/progress'],
      ['GET', '/api/teams/{id}/stream'],
      ['GET', '/api/teams/{id}/skills/{sid}'],
      ['GET', '/api/teams/{id}/skills/{sid}/file'],
      ['GET', '/api/teams/{id}/chief'],
      ['GET', '/api/teams/{id}/chief/threads'],
      ['GET', '/api/projects'],
      ['GET', '/api/projects/{id}/todos'],
      ['GET', '/api/projects/{id}/branches'],
      ['GET', '/api/projects/{id}/builds'],
      ['GET', '/api/projects/{id}/preview-token'],
      ['GET', '/api/todos'],
      ['GET', '/api/todos/{id}'],
      ['GET', '/api/conversations/{id}/messages'],
      ['GET', '/api/conversations/{id}/stream'],
      ['PUT', '/api/streams/{connectionId}/conversations'],
      ['GET', '/api/documents/{id}/diff'],
      ['GET', '/api/schedules'],
      ['GET', '/api/skills'],
      ['GET', '/api/search'],
    ] as const) {
      expect(has(method, path), `${method} ${path}`).toBe(true);
    }
  });

  it.each([
    '/api/projects/{id}/tree',
    '/api/projects/{id}/file',
    '/api/projects/{id}/commits',
    '/api/projects/{id}/commits/{sha}',
  ])('does not register retired project browser route %s', (path) => {
    expect(has('GET', path)).toBe(false);
  });

  it.each(['GET', 'POST'])(
    'does not register the retired category vocabulary %s route',
    (method) => {
      expect(has(method, '/api/projects/{id}/tags')).toBe(false);
    },
  );

  it('covers the observed POST/PATCH list', () => {
    for (const [method, path] of [
      ['POST', '/api/projects/{id}/todos'],
      ['POST', '/api/teams/{id}/providers'],
      ['POST', '/api/schedules'],
      ['PATCH', '/api/teams/{id}/providers/{pid}'],
    ] as const) {
      expect(has(method, path), `${method} ${path}`).toBe(true);
    }
  });

  it('carries query vocabularies for the parameterized GETs', () => {
    const q = (path: string) => WEB_REST_ENDPOINTS.find((e) => e.path === path)?.query ?? [];
    expect(q('/api/projects')).toEqual(['teamId']);
    expect(q('/api/projects/{id}/preview-token')).toEqual(['ref']);
    expect(q('/api/todos')).toEqual(['teamId']);
    expect(q('/api/schedules')).toEqual(['team']);
    expect(q('/api/skills')).toEqual(['teamId']);
    expect(q('/api/teams/{id}/skills/{sid}/file')).toEqual(['fileName']);
    expect(q('/api/search')).toEqual(['q']);
  });

  it('excludes /api/push -- Web Push stays out of spec (R1 final ruling, 02 §9.1/04 §5)', () => {
    expect(has('POST', '/api/push')).toBe(false);
  });

  it('skills write surface rolled back (XMON-109 spec 13 rollback: POST /api/skills + PUT teams/{id}/skills/{sid}); scan surface still absent', () => {
    expect(has('POST', '/api/skills')).toBe(true);
    expect(has('PUT', '/api/teams/{id}/skills/{sid}')).toBe(true);
    expect(has('POST', '/api/skills/scan')).toBe(false);
  });
});

describe('SSE channels (02 §1.2, all SSE, no WS)', () => {
  it('has exactly the three channels', () => {
    expect(SSE_CHANNELS.map((c) => c.endpoint)).toEqual([
      '/api/teams/{id}/stream',
      '/api/conversations/{id}/stream',
      '/api/machine/stream',
    ]);
  });
});

describe('MCP vocabulary (02 §7.2, r3 §6 matrix 1:1)', () => {
  it('server-face whitelist = 15 read groups + 14 write tools = 29', () => {
    expect(MCP_TOOLS_READ).toHaveLength(15);
    expect(MCP_TOOLS_WRITE).toHaveLength(14);
    expect(MCP_TOOLS_READ).toEqual([
      'Todos',
      'Projects',
      'Conversation',
      'Schedules',
      'Attachment',
      'Skills',
      'Machines',
      'Issues',
      'Pull Requests',
      'Workflow Runs',
      'Threads Waiting on Me',
      'Read Thread',
      'Thread Pull Requests',
      'Wait Thread',
      'Search Threads',
    ]);
    expect(MCP_TOOLS_WRITE).toEqual([
      'Create Todo',
      'Update Todo',
      'Message Todo',
      'Confirm Builds',
      'Merge Builds',
      'Cancel Builds',
      'Complete Todos',
      'Close Todos',
      'Reopen Todos',
      'Schedule Todo',
      'Unschedule Todo',
      'Start Thread',
      'Reply Thread',
      'Interrupt Thread',
    ]);
  });

  it('capability groups are the six docs verbatim (02 §7.2)', () => {
    expect(MCP_CAPABILITY_GROUPS).toEqual([
      'Read the workspace',
      'Read the repo',
      'Read progress',
      'Organize work',
      'Run work',
      'Manage lifecycle',
    ]);
  });

  it('tool registry = 29 grant-to-name pairs, whitelist labels remain one-to-one', () => {
    const read = MCP_TOOL_REGISTRY.filter((t) => t.kind === 'read');
    const write = MCP_TOOL_REGISTRY.filter((t) => t.kind === 'write');
    expect(read.map((t) => t.grant)).toEqual([...MCP_TOOLS_READ]);
    expect(write.map((t) => t.grant)).toEqual([...MCP_TOOLS_WRITE]);
    expect(MCP_TOOL_REGISTRY).toHaveLength(29);
    const names = MCP_TOOL_REGISTRY.map((t) => t.name);
    expect(new Set(names).size).toBe(29);
    for (const name of names) expect(name).toMatch(/^[a-z][a-z0-9_]*$/);
    expect(MCP_REGISTRY_BY_NAME.size).toBe(29);
  });

  it('executor minimum-version gate shape (02 §7.1: value self-determined per replica version line [design])', () => {
    expect(MCP_MIN_CLI_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(MCP_MIN_CLI_VERSION_GATE_OBSERVED).toBe('0.1.45');
  });
});

describe('worker memory tools (02 §4.4/r5 §6: worker-step remoteTools memory trio)', () => {
  it('the trio = MEMORY_TOOLS family, shapes pass remoteToolDefSchema', () => {
    expect(WORKER_MEMORY_REMOTE_TOOLS.map((t) => t.name)).toEqual([...MEMORY_TOOLS]);
    for (const def of WORKER_MEMORY_REMOTE_TOOLS) {
      expect(remoteToolDefSchema.safeParse(def).success).toBe(true);
    }
    expect(WORKER_MEMORY_REMOTE_TOOLS.find((t) => t.name === 'memories')?.replaySafe).toBe(true);
    for (const name of ['save_memory', 'update_memory', 'delete_memory']) {
      expect(WORKER_MEMORY_REMOTE_TOOLS.find((t) => t.name === name)?.replaySafe).toBe(true);
    }
    const save = WORKER_MEMORY_REMOTE_TOOLS.find((t) => t.name === 'save_memory');
    expect(save).toBeDefined();
    const props = (save as { parameters: { properties: Record<string, unknown> } }).parameters
      .properties;
    expect(Object.keys(props).sort()).toEqual([
      'content',
      'correction',
      'file',
      'repeats',
      'scope',
    ]);
  });
});

describe('brand slots (02 §5.8 consolidation + replacement plan §2 canonical replacement values)', () => {
  it('covers every 02 §5.8 slot row', () => {
    expect(Object.keys(BRAND_SLOTS)).toEqual([
      'cliCommandName',
      'runnerCommandName',
      'envPrefix',
      'homeDir',
      'workspacesDir',
      'branchPrefix',
      'apiKeyPrefix',
      'machineToken',
      'gitHostDomain',
      'remoteMcpPath',
      'cliPackageName',
      'deepLinkScheme',
      'firstTouchCookie',
      'localStoragePrefix',
      'daemonLog',
      'sessionCookie',
      'manifestName',
    ]);
  });

  it('live values are the replacement cairn family (D3 triggered 2026-09-23, #109)', () => {
    expect(BRAND.cliCommandName).toBe('cairn');
    expect(BRAND.runnerCommandName).toBe('cairn-runner');
    expect(BRAND.envPrefix).toBe('CAIRN_');
    expect(BRAND.homeDirName).toBe('.cairn');
    expect(BRAND.branchPrefix).toBe('cairn/conv-');
    expect(BRAND.apiKeyPrefix).toBe('cairn_');
    expect(BRAND.manifestName).toBe('Cairn');
    expect(BRAND.remoteMcpPath).toBe('/api/mcp');
    expect(BRAND.cliPackageName).toBe('@xiechimon/cairn-cli');
  });

  it('BRAND live values = BRAND_SLOTS replacement column (single-source discipline, replacement plan §2)', () => {
    expect(BRAND.cliCommandName).toBe(BRAND_SLOTS.cliCommandName.replacement);
    expect(BRAND.runnerCommandName).toBe(BRAND_SLOTS.runnerCommandName.replacement);
    expect(BRAND.envPrefix).toBe(BRAND_SLOTS.envPrefix.replacement);
    expect(BRAND.branchPrefix).toBe(BRAND_SLOTS.branchPrefix.replacement);
    expect(BRAND.manifestName).toBe(BRAND_SLOTS.manifestName.replacement);
    expect(BRAND.sessionCookieName).toBe(BRAND_SLOTS.sessionCookie.replacement);
  });

  it('env vars are the CAIRN_ same-shape replacement (replacement plan §2; r3 §1.1 observed original names TDS_*)', () => {
    const {
      githubCreateMinIntervalMs,
      githubCreateHourlyCap,
      webDir,
      githubOauthClientId,
      githubOauthClientSecret,
      token,
      password,
      requireToken,
      auth,
      skillsDir,
      customModelReasoning,
      piCacheRetention,
      hookTimeoutMs,
      claudeBin,
      agentImportHome,
      parentPid,
      ownerChannel,
      localApi,
      localApiPort,
      localApiDir,
      allowPrivateMcpHosts,
      bootstrap,
      daemonLogRedirected,
      deepLinkScheme,
      desktopBundled,
      disableDepsTemplate,
      disableExternalConnectors,
      errorEventLog,
      gitCredFile,
      gitCredHost,
      gitCredProtocol,
      gitCredUsername,
      helperDepth,
      localRunnerEntry,
      localServerEntry,
      mdns,
      mdnsFqdnType,
      mdnsProtocol,
      mdnsType,
      nativeHomeLink,
      otelEndpoint,
      otelEnvFile,
      otelEnvironment,
      otelHeaders,
      parentSessionId,
      portBase,
      portEnd,
      portRange,
      selfUpdateAttempt,
      selfUpdateChild,
      selfUpdateTarget,
      serverHome,
      sharedReadonlyHelper,
      taskTitle,
      updateFeedUrl,
      webOrigin,
      ...observed
    } = ENV_VARS;
    expect(observed).toEqual({
      server: 'CAIRN_SERVER',
      apiKey: 'CAIRN_API_KEY',
      team: 'CAIRN_TEAM',
      workspacesDir: 'CAIRN_WORKSPACES_DIR',
      home: 'CAIRN_HOME',
    });
    expect(parentPid).toBe('CAIRN_PARENT_PID');
    expect(githubCreateMinIntervalMs).toBe('CAIRN_GITHUB_CREATE_MIN_INTERVAL_MS');
    expect(githubCreateHourlyCap).toBe('CAIRN_GITHUB_CREATE_HOURLY_CAP');
    expect(webDir).toBe('CAIRN_WEB_DIR');
    expect(githubOauthClientId).toBe('CAIRN_GITHUB_OAUTH_CLIENT_ID');
    expect(githubOauthClientSecret).toBe('CAIRN_GITHUB_OAUTH_CLIENT_SECRET');
    expect(token).toBe('CAIRN_TOKEN');
    expect(password).toBe('CAIRN_PASSWORD');
    expect(requireToken).toBe('CAIRN_REQUIRE_TOKEN');
    expect(auth).toBe('CAIRN_AUTH');
    expect(skillsDir).toBe('CAIRN_SKILLS_DIR');
    expect(customModelReasoning).toBe('CAIRN_CUSTOM_MODEL_REASONING');
    expect(piCacheRetention).toBe('CAIRN_PI_CACHE_RETENTION');
    expect(hookTimeoutMs).toBe('CAIRN_HOOK_TIMEOUT_MS');
    expect(claudeBin).toBe('CAIRN_CLAUDE_BIN');
    expect(agentImportHome).toBe('CAIRN_AGENT_IMPORT_HOME');
    expect(ownerChannel).toBe('CAIRN_OWNER_CHANNEL');
    expect(localApi).toBe('CAIRN_LOCAL_API');
    expect(localApiPort).toBe('CAIRN_LOCAL_API_PORT');
    expect(localApiDir).toBe('CAIRN_LOCAL_API_DIR');
    expect(allowPrivateMcpHosts).toBe('CAIRN_ALLOW_PRIVATE_MCP_HOSTS');
    expect(bootstrap).toBe('CAIRN_BOOTSTRAP');
    expect(daemonLogRedirected).toBe('CAIRN_DAEMON_LOG_REDIRECTED');
    expect(deepLinkScheme).toBe('CAIRN_DEEP_LINK_SCHEME');
    expect(desktopBundled).toBe('CAIRN_DESKTOP_BUNDLED');
    expect(disableDepsTemplate).toBe('CAIRN_DISABLE_DEPS_TEMPLATE');
    expect(disableExternalConnectors).toBe('CAIRN_DISABLE_EXTERNAL_CONNECTORS');
    expect(errorEventLog).toBe('CAIRN_ERROR_EVENT_LOG');
    expect(gitCredFile).toBe('CAIRN_GIT_CRED_FILE');
    expect(gitCredHost).toBe('CAIRN_GIT_CRED_HOST');
    expect(gitCredProtocol).toBe('CAIRN_GIT_CRED_PROTOCOL');
    expect(gitCredUsername).toBe('CAIRN_GIT_CRED_USERNAME');
    expect(helperDepth).toBe('CAIRN_HELPER_DEPTH');
    expect(localRunnerEntry).toBe('CAIRN_LOCAL_RUNNER_ENTRY');
    expect(localServerEntry).toBe('CAIRN_LOCAL_SERVER_ENTRY');
    expect(mdns).toBe('CAIRN_MDNS');
    expect(mdnsFqdnType).toBe('CAIRN_MDNS_FQDN_TYPE');
    expect(mdnsProtocol).toBe('CAIRN_MDNS_PROTOCOL');
    expect(mdnsType).toBe('CAIRN_MDNS_TYPE');
    expect(nativeHomeLink).toBe('CAIRN_NATIVE_HOME_LINK');
    expect(otelEndpoint).toBe('CAIRN_OTEL_ENDPOINT');
    expect(otelEnvFile).toBe('CAIRN_OTEL_ENV_FILE');
    expect(otelEnvironment).toBe('CAIRN_OTEL_ENVIRONMENT');
    expect(otelHeaders).toBe('CAIRN_OTEL_HEADERS');
    expect(parentSessionId).toBe('CAIRN_PARENT_SESSION_ID');
    expect(portBase).toBe('CAIRN_PORT_BASE');
    expect(portEnd).toBe('CAIRN_PORT_END');
    expect(portRange).toBe('CAIRN_PORT_RANGE');
    expect(selfUpdateAttempt).toBe('CAIRN_SELF_UPDATE_ATTEMPT');
    expect(selfUpdateChild).toBe('CAIRN_SELF_UPDATE_CHILD');
    expect(selfUpdateTarget).toBe('CAIRN_SELF_UPDATE_TARGET');
    expect(serverHome).toBe('CAIRN_SERVER_HOME');
    expect(sharedReadonlyHelper).toBe('CAIRN_SHARED_READONLY_HELPER');
    expect(taskTitle).toBe('CAIRN_TASK_TITLE');
    expect(updateFeedUrl).toBe('CAIRN_UPDATE_FEED_URL');
    expect(webOrigin).toBe('CAIRN_WEB_ORIGIN');
  });

  it('credential formats match the observed shapes (key prefix follows the BRAND slot)', () => {
    expect(API_KEY_PATTERN.test('cairn_0123456789abcdef0123456789abcdef0123456789abcdef')).toBe(
      true,
    );
    expect(API_KEY_PATTERN.test('cairn_short')).toBe(false);
    expect(API_KEY_PATTERN.test('tds_0123456789abcdef0123456789abcdef0123456789abcdef')).toBe(
      false,
    );
    expect(MACHINE_TOKEN_PATTERN.test('a'.repeat(64))).toBe(true);
    expect(DEVICE_ID_PATTERN.test('b'.repeat(32))).toBe(true);
  });

  it('API-key list-row mask follows the r3 §6 display rule', () => {
    const plaintext = `cairn_afe07565${'0'.repeat(40)}`;
    expect(API_KEY_PATTERN.test(plaintext)).toBe(true);
    expect(maskApiKey(plaintext)).toBe('cairn_afe07565…');
  });

  it('SecretBox envelope version word is v1 (01 §4.2)', () => {
    expect(SECRET_BOX_ENVELOPE_VERSION).toBe('v1');
  });
});

describe('record projection (01 §6 / 03 M1; M4a +chief; M7 #308 +stop_pending; #310 +attachment; #319 +branch_sync; spec 12 +github_connection; spec 13 −skill −mcp_server; XMON-109 +skill_audit; XMON-108 +shell_command; #1029 −document_diff; #1137 +webhook_token; #1404 +gate_*; #1491 +autonomy_state +member_activity; #1686 +push_subscription; #2243 +claude_subscription; +devin_subscription; #2233 +queued_message; #2592 +chief_report +retro_proposal; D75 +computer +computer_call; #2501 +client_message; 5346 −chief_report −retro_proposal; seq-13 +computer_browser_lease; −computer_browser_lease; 5349 −chief_summary; 5348 −harness_* −thread_*; seq-11 +external_effect +im_seen_inbound +im_turn_origin; +phone; −autonomy_state −member_activity −schedule_report; +pairing_request; +memory_write_receipt; −pairing_request; +skill_state)', () => {
  it('DB table registry keeps schedules and drops whats_new, webhook_token, shell_command, and memory_candidate (#1796)', () => {
    expect(DB_TABLES).toHaveLength(77);
    expect(DB_TABLES).toContain('skill_state');
    expect(INTERNAL_ONLY_TABLES).toContain('skill_state');
    expect(DB_TABLES).toContain('skill_learning_event');
    expect(INTERNAL_ONLY_TABLES).toContain('skill_learning_event');
    expect(DB_TABLES).toContain('skill_learning_suppression');
    expect(INTERNAL_ONLY_TABLES).toContain('skill_learning_suppression');
    expect(DB_TABLES).toContain('conversation_workspace_snapshot');
    expect(INTERNAL_ONLY_TABLES).toContain('conversation_workspace_snapshot');
    expect(DB_TABLES).not.toContain('phone');
    expect(INTERNAL_ONLY_TABLES).not.toContain('phone');
    expect(DB_TABLES).not.toContain('memory_candidate');
    expect(DB_TABLES).not.toContain('doubao_subscription');
    expect(INTERNAL_ONLY_TABLES).not.toContain('memory_candidate');
    for (const table of [
      'action_journal',
      'action_proposal',
      'action_subscriber',
      'action_wake_outbox',
      'hosted_cleanup_outbox',
      'im_connection',
      'im_pairing_request',
      'mcp_connector',
    ]) {
      expect(DB_TABLES).toContain(table);
      expect(INTERNAL_ONLY_TABLES).toContain(table);
    }
    expect(DB_TABLES).not.toContain('coordinator_run');
    expect(INTERNAL_ONLY_TABLES).not.toContain('coordinator_run');
    expect(DB_TABLES).toContain('coordinator_input');
    expect(INTERNAL_ONLY_TABLES).toContain('coordinator_input');
    expect(DB_TABLES).toContain('coordinator_turn_snapshot');
    expect(INTERNAL_ONLY_TABLES).toContain('coordinator_turn_snapshot');
    expect(DB_TABLES).toContain('deploy_lease');
    expect(INTERNAL_ONLY_TABLES).toContain('deploy_lease');
    expect(INTERNAL_ONLY_TABLES).toContain('task_issue_close');
    expect(INTERNAL_ONLY_TABLES).toContain('computer');
    expect(INTERNAL_ONLY_TABLES).toContain('computer_call');
    expect(INTERNAL_ONLY_TABLES).not.toContain('feature_flag');
    expect(INTERNAL_ONLY_TABLES).not.toContain('chief_report');
    expect(INTERNAL_ONLY_TABLES).not.toContain('retro_proposal');
    for (const retired of [
      'step',
      'steer_pending',
      'step_route',
      'stop_pending',
      'queued_message',
      'step_usage',
      'claude_subscription',
      'devin_subscription',
      'antigravity_subscription',
    ]) {
      expect(DB_TABLES).not.toContain(retired);
      expect(INTERNAL_ONLY_TABLES).not.toContain(retired);
    }
    expect(DB_TABLES).toContain('autonomous_merge_admission');
    expect(INTERNAL_ONLY_TABLES).toContain('autonomous_merge_admission');
    expect(DB_TABLES).toContain('build_feedback');
    expect(DB_TABLES).toContain('build_outcome_backfill');
    expect(DB_TABLES).toContain('github_label');
    expect(DB_TABLES).toContain('todo_github_label');
    expect(JOIN_ONLY_TABLES).toEqual(['todo_github_label', 'todo_run']);
    expect(DB_TABLES).toContain('chief');
    expect(DB_TABLES).toContain('attachment');
    expect(DB_TABLES).toContain('github_connection');
    expect(DB_TABLES).toContain('schedule');
    expect(DB_TABLES).not.toContain('schedule_report');
    expect(DB_TABLES).not.toContain('autonomy_state');
    expect(DB_TABLES).not.toContain('member_activity');
    expect(DB_TABLES).not.toContain('feishu_binding');
    expect(DB_TABLES).not.toContain('harness_eval_attempts');
    expect(DB_TABLES).not.toContain('harness_profile');
    expect(DB_TABLES).not.toContain('thread_conversation');
    expect(DB_TABLES).not.toContain('thread_entry');
    expect(DB_TABLES).toContain('push_subscription');
    expect(DB_TABLES).toContain('push_digest_item');
    expect(DB_TABLES).toContain('push_delivery');
    expect(INTERNAL_ONLY_TABLES).toContain('push_delivery');
    expect(DB_TABLES).not.toContain('apns_device');
    expect(INTERNAL_ONLY_TABLES).not.toContain('apns_device');
    expect(DB_TABLES).toContain('routing_rule');
    expect(INTERNAL_ONLY_TABLES).toContain('routing_rule');
    expect(DB_TABLES).toContain('work_policy');
    expect(INTERNAL_ONLY_TABLES).toContain('work_policy');
    expect(DB_TABLES).toContain('chief_turn_usage');
    expect(INTERNAL_ONLY_TABLES).toContain('chief_turn_usage');
    expect(DB_TABLES).not.toContain('chief_summary');
    expect(INTERNAL_ONLY_TABLES).not.toContain('chief_summary');
    expect(DB_TABLES).toContain('client_message');
    expect(INTERNAL_ONLY_TABLES).toContain('client_message');
    expect(DB_TABLES).toContain('due_event');
    expect(INTERNAL_ONLY_TABLES).toContain('due_event');
    expect(DB_TABLES).toContain('thread_pr');
    expect(INTERNAL_ONLY_TABLES).toContain('thread_pr');
    expect(DB_TABLES).toContain('composer_draft');
    expect(INTERNAL_ONLY_TABLES).toContain('composer_draft');
    for (const t of ['external_effect', 'im_seen_inbound', 'im_turn_origin']) {
      expect(DB_TABLES).toContain(t);
      expect(INTERNAL_ONLY_TABLES).toContain(t);
    }
    expect(DB_TABLES).not.toContain('shell_command');
    expect(DB_TABLES).not.toContain('whats_new');
    expect(DB_TABLES).not.toContain('skill');
    expect(DB_TABLES).toContain('skill_audit');
    expect(DB_TABLES).not.toContain('webhook_token');
    for (const t of ['gate_digest', 'gate_round', 'gate_verdict', 'gate_state']) {
      expect(DB_TABLES).toContain(t);
      expect(INTERNAL_ONLY_TABLES).toContain(t);
    }
  });

  it('record shapes cover exactly the 19 wire tables (joins and internal tables have none; skill and mcp_server are projections with no table slot)', () => {
    expect(Object.keys(RECORD_SCHEMAS)).toHaveLength(19);
    expect(Object.keys(RECORD_SCHEMAS)).toEqual(
      DB_TABLES.filter(
        (t) =>
          !(JOIN_ONLY_TABLES as readonly string[]).includes(t) &&
          !(INTERNAL_ONLY_TABLES as readonly string[]).includes(t),
      ),
    );
  });
});

describe('AgentBackend seam (01 §5, 00/D1 seam)', () => {
  it('BACKEND_RUNTIME_IDS covers claude-code and all non-pi OAR_MANAGED_HARNESSES; pi is still not a backend identity', () => {
    expect(BACKEND_RUNTIME_IDS).toEqual([
      'claude-code',
      ...OAR_MANAGED_HARNESSES.map((h) => h.id).filter((id) => id !== 'pi'),
    ]);
    expect(BACKEND_RUNTIME_IDS).not.toContain('pi');
    for (const id of BACKEND_RUNTIME_IDS) {
      expect(MODEL_SOURCE_RUNTIMES).toContain(id);
    }
  });

  it('isBackendRuntimeId: outside the vocabulary (custom provider id / pi / null / undefined) always false', () => {
    expect(isBackendRuntimeId('claude-code')).toBe(true);
    expect(isBackendRuntimeId('gemini')).toBe(false);
    expect(isBackendRuntimeId('devin')).toBe(true);
    expect(isBackendRuntimeId('antigravity')).toBe(true);
    expect(isBackendRuntimeId('doubao')).toBe(false);
    expect(isBackendRuntimeId('stub-gw')).toBe(false);
    expect(isBackendRuntimeId('pi')).toBe(false);
    expect(isBackendRuntimeId('anthropic')).toBe(false);
    expect(isBackendRuntimeId(null)).toBe(false);
    expect(isBackendRuntimeId(undefined)).toBe(false);
  });
});

describe('thinking-level capability read surface (XMON-16 / #499 B3 ruling A)', () => {
  it('THINKING_LEVELS = pi ThinkingLevel seven tiers verbatim', () => {
    expect(THINKING_LEVELS).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('capability read-surface envelope accepts only in-vocabulary tiers (out-of-vocabulary always rejected)', () => {
    expect(
      capabilitiesResponseSchema.parse({
        thinkingLevels: ['off', 'max'],
        githubOAuth: false,
        githubDeviceInstallUrl: null,
      }),
    ).toEqual({
      thinkingLevels: ['off', 'max'],
      githubOAuth: false,
      githubDeviceInstallUrl: null,
    });
    expect(
      capabilitiesResponseSchema.safeParse({
        thinkingLevels: ['ultra'],
        githubOAuth: false,
        githubDeviceInstallUrl: null,
      }).success,
    ).toBe(false);
    expect(
      capabilitiesResponseSchema.safeParse({
        thinkingLevels: [],
        githubOAuth: false,
        githubDeviceInstallUrl: null,
      }).success,
    ).toBe(true);
  });
});

describe('machine wire (02 §5 canonical, wire layer enters CI)', () => {
  it('MACHINE_WIRE covers exactly the 6 endpoint paths (single source)', () => {
    expect(MACHINE_WIRE).toHaveLength(6);
    expect(MACHINE_WIRE.map((w) => w.path)).toEqual(MACHINE_ENDPOINTS.map((e) => e.path));
  });

  it('enroll/stream verbs match observed evidence (enroll POST + SSE stream)', () => {
    const byPath = Object.fromEntries(MACHINE_WIRE.map((w) => [w.path, w.method]));
    expect(byPath['/api/machine/enroll']).toBe('POST');
    expect(byPath['/api/machine/stream']).toBe('GET');
    expect(byPath['/api/machine/me']).toBe('GET');
    expect(byPath['/api/machine/presence']).toBe('POST');
  });
});

describe('PUBLISHED_PACKAGES', () => {
  it('install command and start command come from the same published package (package name and command name paired)', () => {
    const pairs: Record<string, string> = {
      '@xiechimon/cairn': 'cairn',
      '@xiechimon/cairn-cli': 'cairn-runner',
    };
    for (const published of Object.values(PUBLISHED_PACKAGES))
      expect(pairs[published.name]).toBe(published.command);
  });
});
