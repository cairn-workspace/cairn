export interface RestEndpoint {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly query?: readonly string[];
  readonly note?: string;
}

export const WEB_REST_ENDPOINTS: readonly RestEndpoint[] = [
  { method: 'GET', path: '/api/user/me' },
  { method: 'GET', path: '/api/teams', note: '恒 seed 一行（02 §2.2）' },
  { method: 'GET', path: '/api/teams/{id}/members', note: 'Agent 列表实际走此端点（r5 §1）' },
  { method: 'GET', path: '/api/teams/{id}/machines' },
  {
    method: 'GET',
    path: '/api/teams/{team}/machines/runner-update-all',
    note: 'multi-runner Update All batch status',
  },
  {
    method: 'POST',
    path: '/api/teams/{team}/machines/runner-update-all',
    note: 'trigger multi-runner Update All with graceful drain',
  },
  {
    method: 'POST',
    path: '/api/machines/{id}/runner-update',
    note: 'trigger single-runner update with graceful drain',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/machines/{mid}/accounts/{vendor}/login',
    note: 'owner-only unified runner account login relay start (returns 202 { loginId })',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/machines/{mid}/accounts/{vendor}/{accountId}/quota/refresh',
    note: 'owner-only per-account manual quota refresh on a specific runner',
  },
  {
    method: 'GET',
    path: '/api/teams/{id}/machines/{mid}/accounts/logins/{loginId}',
    note: 'owner-only unified runner account login relay state snapshot',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/machines/{mid}/accounts/logins/{loginId}/code',
    note: 'owner-only unified runner account login relay code submission (written to stdin only)',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/machines/{mid}/accounts/logins/{loginId}/cancel',
    note: 'owner-only unified runner account login relay cancellation and fresh dir cleanup',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/account-logins/refresh',
    note: 'owner-only ask every connected runner to look for CLI logins again (returns 202 { asked })',
  },
  {
    method: 'GET',
    path: '/api/teams/{id}/account-syncs',
    note: 'owner-only syncs of a signed-in account to other runners, with per-runner state',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/account-syncs',
    note: 'owner-only start syncing an account from one runner to others (returns 202 { syncId })',
  },
  {
    method: 'PATCH',
    path: '/api/teams/{id}/account-syncs/{syncId}',
    note: 'owner-only turn adding later runners automatically on or off',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/account-syncs/{syncId}/retry',
    note: 'owner-only retry the named runners that failed',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/account-syncs/{syncId}/code',
    note: 'owner-only relay the pasted authorization code to the authorizing runner',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/account-syncs/{syncId}/cancel',
    note: 'owner-only end a pending authorization; its waiting runners need authorizing again',
  },
  { method: 'GET', path: '/api/computers', note: 'the team computers (D75 P8a)' },
  {
    method: 'POST',
    path: '/api/teams/{teamId}/computers/{computerId}/screen',
    note: 'D75: mint one sealed viewer capability for a screen or controlled terminal',
  },
  {
    method: 'POST',
    path: '/api/teams/{teamId}/computers/{computerId}/control',
    note: 'D75: acquire the user control lease',
  },
  {
    method: 'PATCH',
    path: '/api/teams/{teamId}/computers/{computerId}/control',
    note: 'D75: renew the matching live user control lease',
  },
  {
    method: 'DELETE',
    path: '/api/teams/{teamId}/computers/{computerId}/control',
    note: 'D75: release user control and close its live channels',
  },
  {
    method: 'GET',
    path: '/api/server/deploy',
    note: 'deploy.json next to server.db, when whoever deployed the server wrote one (#2427)',
  },
  {
    method: 'GET',
    path: '/api/server/version',
    note: 'build version, short commit, busy flag and host updater status',
  },
  {
    method: 'GET',
    path: '/api/server/drain-status',
    note: 'exact zero-cooldown counts of active coordinator turns, worker sessions, and computer calls',
  },
  {
    method: 'POST',
    path: '/api/server/update',
    note: 'asks the host updater to update the server when safe',
  },
  {
    method: 'GET',
    path: '/api/server/host-migration/status',
    note: 'whether target host is empty enough to receive a migration',
  },
  {
    method: 'POST',
    path: '/api/server/host-migration/export',
    note: 'export local host data bundle for move-to-another-host',
  },
  {
    method: 'POST',
    path: '/api/server/host-migration/import',
    note: 'import a host migration bundle; replaceExisting=1 backs up and replaces a target that has data',
  },
  {
    method: 'POST',
    path: '/api/server/host-migration/move',
    note: 'orchestrate export+import+runner enrollment from source to target host',
  },
  {
    method: 'DELETE',
    path: '/api/server/host-migration/local-data',
    note: 'delete retained local host data after confirmed move',
  },
  { method: 'GET', path: '/api/teams/{id}/providers', note: 'presets[] 38 项原样（r3 §2）' },
  {
    method: 'GET',
    path: '/api/teams/{id}/mcp-connectors/local',
    note: "MCP entries found in runners' host harness configs, not yet added",
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/mcp-connectors/local/import',
    note: 'add one found entry to the team MCP list',
  },
  {
    method: 'GET',
    path: '/api/teams/{id}/mcp-connectors/directory',
    note: 'curated remote MCP directory and Composio key status',
  },
  {
    method: 'GET',
    path: '/api/teams/{id}/mcp-connectors/composio',
    note: 'live Composio toolkits and connector states',
  },
  {
    method: 'PUT',
    path: '/api/teams/{id}/mcp-connectors/composio/key',
    note: 'validate and store team Composio API key',
  },
  {
    method: 'DELETE',
    path: '/api/teams/{id}/mcp-connectors/composio/key',
    note: 'remove team Composio API key',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/mcp-connectors/composio/connect',
    note: 'connect or initiate OAuth for a Composio toolkit',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/mcp-connectors/composio/{cid}/complete',
    note: 'complete Composio OAuth and verify connector tools',
  },
  { method: 'GET', path: '/api/teams/{id}/models' },
  { method: 'GET', path: '/api/teams/{id}/model-routing' },
  {
    method: 'GET',
    path: '/api/teams/{id}/routing-settings',
    note: 'D60 PR8: routing_rule + work_policy settings (flag state included)',
  },
  {
    method: 'GET',
    path: '/api/teams/{id}/usage/daily',
    note: 'tokens per local day, Coordinator and tasks apart (?days=1..371&tz=IANA)',
  },
  { method: 'GET', path: '/api/teams/{id}/top-models', note: 'team Top Models list or null' },
  { method: 'PUT', path: '/api/teams/{id}/top-models', note: 'replace the Top Models list' },
  {
    method: 'PATCH',
    path: '/api/teams/{id}/routing-rules/{use}',
    note: 'D60 PR8: upsert a routing_rule by use',
  },
  {
    method: 'PATCH',
    path: '/api/teams/{id}/work-policies/{use}',
    note: 'D60 PR8: upsert a work_policy by use',
  },
  {
    method: 'PATCH',
    path: '/api/teams/{id}/git-settings',
    note: 'update team branchPrefix and autoFixNewPrs default (#6370)',
  },
  {
    method: 'GET',
    path: '/api/teams/{id}/worktrees',
    note: 'list worktrees reported by team runners (#6370)',
  },
  {
    method: 'DELETE',
    path: '/api/teams/{id}/worktrees/{machineId}/{worktreeId}',
    note: 'ask a runner to safely remove an idle worktree (#6370)',
  },
  { method: 'GET', path: '/api/teams/{id}/notifications', note: '→ {unreadThreadIds}（02 §9.1）' },
  { method: 'GET', path: '/api/teams/{id}/progress' },
  { method: 'GET', path: '/api/teams/{id}/stream', note: 'SSE，见 protocol/sse.ts' },
  {
    method: 'GET',
    path: '/api/teams/{id}/skills/{sid}',
    note: 'spec 13 #367：本地目录现扫投影（sid = frontmatter name 回落目录名）',
  },
  {
    method: 'GET',
    path: '/api/teams/{id}/skills/{sid}/file',
    query: ['fileName'],
    note: 'spec 13 #367：技能目录文件读面（磁盘现读，文本投影）',
  },
  {
    method: 'GET',
    path: '/api/teams/{id}/skills/{sid}/versions',
    note: 'list pre-update snapshots saved under .history/<skillId>/',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/skills/{sid}/rollback',
    note: 'body {versionId?}: restore a saved snapshot (latest by default) after backing up current files',
  },
  {
    method: 'PUT',
    path: '/api/teams/{id}/skills/{sid}/lock',
    note: 'body {locked}: a locked skill cannot be changed by any agent or archived; people still edit it',
  },
  {
    method: 'GET',
    path: '/api/teams/{id}/archived-skills',
    note: 'skills the daily lifecycle sweep archived after 90 days without use',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/archived-skills/{sid}/restore',
    note: 'move an archived skill back; 409 when an active skill has the same name',
  },
  {
    method: 'GET',
    path: '/api/teams/{id}/chief',
    query: ['threadId'],
    note: '{chief, agentActor, context, watches, wakes, orchestration, outage}; orchestration = latest orchestrate turn {todoId, state, error} or null',
  },
  {
    method: 'GET',
    path: '/api/teams/{id}/chief/threads',
    note: 'the main Coordinator thread first, then one thread per opened project channel',
  },
  {
    method: 'GET',
    path: '/api/teams/{id}/chief/threads/{tid}/compactions/{cid}',
    note: 'the structured human-readable summary of one compaction segment (generated on demand and cached if absent), with live task status enrichment; thread-scoped 404 for another thread, user or a non-marker id',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/chief/threads/{tid}/handoff',
    note: 'archive a Coordinator thread, generate a structured handoff memo, and start a clean continuation thread preserving pending todo links',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/chief/threads/{threadId}/holding-updates/flush',
    note: 'flush held background worker updates for a Coordinator thread into one structured catch-up summary immediately',
  },
  {
    method: 'GET',
    path: '/api/teams/{id}/chief/memory-usage',
    note: '{usage|null}: the newest chief step carrying a memoryTrace, with stepId, threadId, createdAt and the injected/recalled id lists',
  },
  {
    method: 'GET',
    path: '/api/teams/{id}/runs',
    query: ['thread', 'limit', 'before', 'problems'],
    note: 'RunListPage: Coordinator turns of one thread (thread=) or of every team thread merged with task builds, newest first, 20 a page, with a cursor; problems=1 keeps failed, stopped and quota runs',
  },
  {
    method: 'GET',
    path: '/api/teams/{id}/runs/{runId}',
    query: ['download'],
    note: 'RunTrace of one Coordinator turn or task build, redacted; the page caps long values, download=1 returns the whole run as a JSON file',
  },
  {
    method: 'GET',
    path: '/api/teams/{id}/chief/memory-corrections',
    note: '{corrections}: recorded user corrections, newest first, at most 200, each with the user words, the saved rule the agent pointed at, whether the turn memory index held it, and the turn',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/chief/channels/{projectId}',
    note: 'find or create the project channel thread; 201 with a greeting turn queued when created, 200 when it exists; 404 for a project outside the team, 409 when archived',
  },
  { method: 'GET', path: '/api/projects', query: ['teamId'] },
  { method: 'GET', path: '/api/projects/{id}/todos' },
  { method: 'GET', path: '/api/projects/{id}/branches' },
  { method: 'GET', path: '/api/projects/{id}/builds' },
  {
    method: 'GET',
    path: '/api/projects/{id}/preview-token',
    query: ['ref'],
    note: 'mints a short-lived preview token and strict-CSP preview URL (/preview/projects/{projectId}[/versions/{versionId}])',
  },
  {
    method: 'POST',
    path: '/api/projects/{id}/preview-token',
    note: 'mints a short-lived preview token and strict-CSP preview URL (body: optional versionId, ref, ttlMs)',
  },
  { method: 'GET', path: '/api/todos', query: ['teamId'] },
  { method: 'GET', path: '/api/tasks', query: ['teamId', 'sectioned'] },
  { method: 'GET', path: '/api/todos/{id}' },
  {
    method: 'POST',
    path: '/api/todos/{id}/runner',
    note: 'body {machineId}; runs a waiting task on that Runner this time; 409 once claimed, after a session, for a local-path project or when the Runner fails a hard gate',
  },
  {
    method: 'POST',
    path: '/api/todos/{id}/messages',
    note: 'body {content, clientMessageId}; a repeated clientMessageId returns the first response and delivers nothing again; a person messages the thread directly (steer, plan revision or restart by phase) and the Coordinator gets a thread-message row (D65)',
  },
  {
    method: 'GET',
    path: '/api/artifacts',
    note: 'every file an agent delivered to the team (task and Coordinator chat), one entry per file with its newest version; archived=1 lists the archived ones',
  },
  {
    method: 'POST',
    path: '/api/todos/{id}/app',
    note: 'start, keep, stop or hand back the web app the task offered',
  },
  { method: 'GET', path: '/api/todos/{id}/app/output' },
  {
    method: 'GET',
    path: '/api/todos/{id}/design',
    note: 'artifacts of the task with their kind: current version, version count, live share token; shareOrigin is the relay origin or null',
  },
  { method: 'GET', path: '/api/todos/{id}/design/{fileName}/versions', note: 'by seq descending' },
  {
    method: 'POST',
    path: '/api/todos/{id}/design/{fileName}/versions',
    note: 'saves a whiteboard edited in the artifact panel: one user version per editing session (sessionVersionId), or restoredFromVersionId brings an older version back as the newest',
  },
  {
    method: 'GET',
    path: '/api/attachments/{id}/artifact',
    note: 'the task artifact this attachment is a version of: file, kind, version seq and count',
  },
  {
    method: 'GET',
    path: '/api/teams/{id}/artifact-notes',
    note: "the caller's pinned artifact notes; status draft, sent, or handled once a later delivery lands in the same scope",
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/artifact-notes',
    note: 'body {scopeKey, fileName, versionLabel, n, anchor, body, token, route}; token is one image attachment',
  },
  {
    method: 'PATCH',
    path: '/api/teams/{id}/artifact-notes/{noteId}',
    note: 'update body or anchor on unsent draft notes only',
  },
  {
    method: 'DELETE',
    path: '/api/teams/{id}/artifact-notes/{noteId}',
    note: 'unsent notes only',
  },
  {
    method: 'GET',
    path: '/api/design/versions/{versionId}/page',
    note: 'the version HTML under the Open Design sandbox CSP; ?print=1 adds allow-modals and print()',
  },
  {
    method: 'GET',
    path: '/api/attachments/{id}/document-preview',
    note: 'docx, pptx, xlsx text sections (borrowed from Open Design)',
  },
  {
    method: 'GET',
    path: '/api/attachments/{id}/thumbnail',
    note: 'JPEG of the first screen of a ready deliverable page, captured once by the desktop app; 404 without it',
  },
  { method: 'POST', path: '/api/projects/{id}/archive', note: 'sets project.archivedAt' },
  { method: 'POST', path: '/api/projects/{id}/unarchive', note: 'clears project.archivedAt' },
  { method: 'GET', path: '/api/conversations/{id}/messages', note: 'chief 会话同族（r5 §3.6）' },
  {
    method: 'POST',
    path: '/api/conversations/{id}/messages/{messageId}/file',
    note: 'Read a file named in a reply from the producing workspace (docs/design/task-file-links.md)',
  },
  { method: 'GET', path: '/api/conversations/{id}/stream', note: 'SSE，见 protocol/sse.ts' },
  {
    method: 'PUT',
    path: '/api/streams/{connectionId}/conversations',
    note: '设定团队流连接订阅的会话集合，见 protocol/sse.ts',
  },
  {
    method: 'GET',
    path: '/api/documents/{id}/diff',
    note: 'plan.md unified diff（02 §4.2/r5 §4）',
  },
  { method: 'GET', path: '/api/schedules', query: ['team'] },
  { method: 'POST', path: '/api/webhook/schedule/{token}' },
  {
    method: 'GET',
    path: '/api/skills',
    query: ['teamId'],
    note: 'spec 13 #367：每次请求现扫本地技能目录，无缓存不入库',
  },
  {
    method: 'GET',
    path: '/api/capabilities',
    note: '[设计] 能力读面（XMON-16 / #499 B3 裁决 A）：引擎能力词表送 web——载荷 = 思考强度档位，单源 shared THINKING_LEVELS',
  },
  { method: 'GET', path: '/api/search', query: ['q'], note: '⌘K [设计] 自设（02 §6.3）' },
  {
    method: 'POST',
    path: '/api/projects/{id}/todos',
    note: 'body {title,spec,output?}; retired category assignments are rejected before writes',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/notifications/{entityId}/read',
    note: 'flips readAt; 404 without a row',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/notifications/{entityId}/unread',
    note: 'clears readAt; creates the row for an existing todo',
  },
  { method: 'POST', path: '/api/teams/{id}/providers' },
  {
    method: 'GET',
    path: '/api/teams/{id}/push/key',
    note: '#1686: VAPID public-key endpoint for pushManager.subscribe applicationServerKey',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/push/subscriptions',
    note: '#1686: Web Push subscription upload with shared validation and endpoint upsert',
  },
  {
    method: 'DELETE',
    path: '/api/teams/{id}/push/subscriptions',
  },
  { method: 'POST', path: '/api/teams/{id}/push/receipts' },
  { method: 'POST', path: '/api/teams/{id}/push/test' },
  { method: 'GET', path: '/api/teams/{id}/push/test/{deliveryId}' },
  {
    method: 'POST',
    path: '/api/skills',
    query: ['teamId'],
    note: 'XMON-109（spec 13 回摆）：写路径——建技能目录（body {name,description,files[]}，frontmatter 是唯一真值）；→ 201 record',
  },
  {
    method: 'PUT',
    path: '/api/teams/{id}/skills/{sid}',
    note: 'XMON-109（spec 13 回摆）：写路径——覆写式更新（列出者覆写、未列者保留；改名须携带新 SKILL.md）',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/skills/import',
    note: '#1170：导入通道——body {localPath} / {url} / {computerSkillId} 三选一（本地目录 / GitHub 公共仓子目录 / 复制执行机技能为 Cairn 技能）；落盘复用 createLocalSkill 校验；SSRF/路径守卫见 services/skill-import.ts',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/skills/{sid}/refresh',
    note: '#1170：按记录的来源重拉（技能 id 不变，复用 updateLocalSkill 覆写语义）；无来源记录 = 404；本地已修改时 409 code=skill_modified，body {replaceModified:true} 才覆盖',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/skills/check-updates',
    note: '检查导入技能的上游版本（10 分钟内查过的跳过，GitHub 限流时静默停止）；→ 技能列表，含 source.updateAvailable / source.modified',
  },
  { method: 'POST', path: '/api/schedules' },
  { method: 'PATCH', path: '/api/teams/{id}/providers/{pid}' },
  {
    method: 'POST',
    path: '/api/teams/{id}/providers/probe-models',
    note: 'pre-create key check and upstream model read; falls back to the preset catalog when the provider has no /models',
  },
  {
    method: 'POST',
    path: '/api/machines/{id}/pty-token',
    note: 'mints a short-lived PTY WebSocket token for on-demand manual shell (/api/machines/{id}/pty/{channelId}) with 2–5 min warm-idle keepalive',
  },
  {
    method: 'DELETE',
    path: '/api/machines/{id}/pty/{sessionKey}',
    note: 'explicitly closes a manual shell PTY session and tears down its process tree',
  },
  {
    method: 'POST',
    path: '/api/machines/{id}/speech-models/{modelId}',
    note: 'downloads a speech model onto the machine; progress arrives with machine presence',
  },
  {
    method: 'DELETE',
    path: '/api/machines/{id}/speech-models/{modelId}',
    note: 'stops the download or deletes the speech model from the machine',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/transcriptions',
    note: 'transcribes one recorded clip on a runner that has a speech engine; 503 no_capable_runner when none has',
  },
  {
    method: 'POST',
    path: '/api/teams/{id}/transcriptions/session',
    note: 'opens a short-lived WebSocket channel that streams microphone audio to a runner and partial text back',
  },
  {
    method: 'GET',
    path: '/api/oar/sessions/{id}/handoff-targets',
    note: 'runners a worker stopped on its quota can continue on: online, passing the worker dispatch check for its runtime and model, and reachable by its pushed work -> {targets: [{machineId, name}]}',
  },
  {
    method: 'POST',
    path: '/api/oar/sessions/{id}/ship',
    note: 's133 (Amp Ship): resumes a finished project task session in its own worktree and branch with the project shipInstruction (or default rebase+push prompt) -> 202 {shipId} or 409 {reason}',
  },
  {
    method: 'GET',
    path: '/api/oauth/callback',
    query: ['code', 'state', 'error'],
    note: '#231 [设计]：收码 → token 密封落 provider 行（02 §8）→ 302 回 providers 页',
  },
];

export const DELETE_FACE = {
  status: '[推断]',
  rule: 'REST 同名 DELETE（02 §6.1）',
  resources: [
    'teams/{id}/machines',
    'teams/{id}/skills',
    'teams/{id}/providers',
    'teams/{id}/secrets',
    'todos',
    'schedules',
  ],
} as const;

export const NON_REPLICATED_ENDPOINTS = [
  {
    method: 'POST',
    path: '/api/push',
    reason: 'Web Push 订阅上传——R1 已裁决有意 divergence（02 §9.1 终裁、04 §5）',
  },
] as const;
