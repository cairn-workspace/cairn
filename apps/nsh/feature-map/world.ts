import { writeFile } from "fs/promises";
import { SAMPLES } from "../test/outputs/document-samples.ts";
import type { OpenOptions, StubResponse } from "nsh/test";
import type { Situation } from "./map";
import { runtimeTellsMore } from "./world-runtime.ts";
import { STORAGE_KEYS } from "../src/lib/storage-keys.ts";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

const NOW = Date.now();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const GB = 1024;
const ago = (ms: number) => NOW - ms;
const iso = (at: number) => new Date(at).toISOString();
const ok = (body: unknown): StubResponse => ({ status: 200, body });
const stream: StubResponse = {
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
};

const windows = (week: number, fiveHours: number) => ({
  windows: [
    { name: "weekly", durationMs: 7 * DAY, usedPercent: week, resetsAt: iso(NOW + 3 * DAY) },
    { name: "five_hour", durationMs: 5 * HOUR, usedPercent: fiveHours, resetsAt: iso(NOW + 2 * HOUR) },
  ],
});

const ACCOUNTS = {
  claude: {
    activeAccountId: "acc-claude-1",
    canSignIn: true,
    accounts: [
      { id: "acc-claude-1", label: "主力", identity: "alex@example.com", state: "signed-in", plan: "Max", usage: windows(62, 35) },
      { id: "acc-claude-2", label: "备用", identity: "studio@example.com", state: "signed-in", plan: "Pro", usage: windows(12, 0) },
    ],
  },
  codex: {
    activeAccountId: "acc-codex-1",
    canSignIn: true,
    accounts: [{ id: "acc-codex-1", identity: "alex@example.com", state: "signed-in", plan: "Pro", usage: windows(28, 8) }],
  },
  antigravity: { accounts: [], detected: { identity: "alex@example.com" }, canSignIn: true },
};

const machine = (id: string, name: string, over: Record<string, unknown> = {}, capabilities: Record<string, unknown> = {}) => ({
  id,
  name,
  displayName: name,
  kind: "desktop",
  online: true,
  running: [],
  queued: [],
  latestCliVersion: "0.1.1600",
  syncHealth: { syncedSkillsCount: 24, syncedMcpCount: 3 },
  capabilities: {
    computerName: name,
    osPlatform: "darwin",
    arch: "arm64",
    desktop: { ready: true },
    hardware: { cpuCores: 10, memoryTotalMb: 32 * GB, diskFreeMb: 210 * GB },
    workspaceDisk: { freeMb: 210 * GB, location: { totalMb: 512 * GB } },
    runtimes: [
      { runtime: "claude", installState: "available", version: "2.1.90", authState: "logged_in" },
      { runtime: "codex", installState: "available", version: "0.177.3", authState: "logged_in" },
      { runtime: "opencode", installState: "available", version: "1.9.0", authState: "logged_out" },
    ],
    accounts: ACCOUNTS,
    transcribe: {
      supported: true,
      available: true,
      models: [
        { id: "qwen3-asr-0.6b", label: "Qwen3-ASR", sizeBytes: 645_356_192, languages: 30, vocabulary: true, state: "ready" },
        { id: "sense-voice-small", label: "SenseVoice", sizeBytes: 252_684_608, languages: 5, vocabulary: false, state: "absent" },
      ],
    },
    ...capabilities,
  },
  ...over,
});

const MACHINES = [
  machine("m1", "Mac Studio", { running: [{ threadId: "t-run", title: "给搜索结果加上高亮", projectId: "p1", startedAt: ago(6 * MIN) }] }),
  machine(
    "m2",
    "MacBook Air",
    {},
    {
      desktop: { ready: false, reason: "needs-permission" },
      workspaceDisk: { freeMb: 21 * GB, location: { totalMb: 228 * GB } },
      cleanup: [
        { id: "worktrees", sizeMb: 18 * GB },
        { id: "caches", sizeMb: 11 * GB },
        { id: "logs", sizeMb: 512 },
      ],
    },
  ),
  machine("m3", "Linux 服务器", { online: false, lastSeenAt: ago(3 * DAY) }, { osPlatform: "linux", arch: "x64" }),
  machine("m-ios-sim", "iPhone 16 Pro", { kind: "simulator", online: true }, { osPlatform: "ios", osDistribution: "iOS 18.4" }),
];

const task = (id: string, title: string, projectId: string, section: string, phase: string, seqNum: number, over: Record<string, unknown> = {}) => ({
  id,
  title,
  projectId,
  section,
  phase,
  seqNum,
  oarSessionId: `oar-${id}`,
  latestBuildId: `b-${id}`,
  lastRunAt: ago(seqNum * MIN),
  request: title,
  execution: { runtime: "claude", modelId: "claude-sonnet-5-5", provider: "claude", machineId: "m1" },
  ...over,
});

const TODOS = [
  task("t-ask", "登录页改用通行密钥", "p1", "needs_input", "waiting", 12),
  task("t-merge", "修复 Safari 里点不动的登录按钮", "p1", "needs_input", "waiting_merge", 25, { hasChanges: true }),
  task("t-run", "给搜索结果加上高亮", "p1", "working", "running", 6),
  task("t-queue", "把图片换成 AVIF", "p2", "working", "queued", 3, { oarSessionId: null, latestBuildId: null, execution: { runtime: "codex", modelId: "gpt-5.4", machineId: "m2" } }),
  task("t-fail", "升级到 Node 24", "p2", "resolved", "failed", 90, { execution: { runtime: "opencode", modelId: "deepseek-v4.1-flash", machineId: "m1" } }),
  task("t-done", "写 1.8 版更新日志", "p1", "resolved", "done", 130, { execution: { runtime: "codex", modelId: "gpt-5.4", machineId: "m1" } }),
];

export const BOOTSTRAP = {
  teamId: "team-demo",
  teams: [{ id: "team-demo", name: "Alex Chen", automaticAccountSwitching: true }],
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
  githubLogin: "alexchen",
  gitSettings: { branchPrefix: "cairn/", autoFixNewPrs: true, autoArchiveMerged: false },
  projects: [
    {
      id: "p1",
      name: "小店",
      icon: "cart",
      color: "teal",
      group: "项目",
      description: "网店前台和结账",
      instructions: "改动先跑 pnpm test，再给截图。",
      repoKind: "github",
      githubRepo: "acme/shop",
      baseBranch: "main",
      landingMode: "branch",
      repositories: [
        { repoKind: "github", githubRepo: "acme/shop", baseBranch: "main" },
        { repoKind: "github", githubRepo: "acme/payments", baseBranch: "main" },
      ],
    },
    { id: "p2", name: "官网", icon: "globe", color: "slate", group: "项目", repoKind: "local", localPath: "~/code/site", localMachineId: "m1", baseBranch: "main", landingMode: "main" },
    { id: "p3", name: "读书笔记", icon: "book", color: "amber", group: "生活" },
    { id: "p-old", name: "旧版后台", icon: "box", group: "项目", archivedAt: iso(ago(40 * DAY)) },
  ],
  todos: TODOS,
  prs: [
    {
      buildId: "b-t-merge", threadId: "t-merge", projectId: "p1", repo: "acme/shop", number: 318, title: "Fix the sign-in button in Safari",
      url: "https://github.com/acme/shop/pull/318", state: "open", mergeState: "clean", additions: 42, deletions: 9, branch: "cairn/safari-sign-in", base: "main",
      checks: { passed: 6, failed: 0, running: 0, total: 6, failedNames: [] }, head: "a1b2c3d", checksReadFor: "a1b2c3d", verdict: null,
      autoFix: true, mergeWhenReady: false, autoArchive: false, dismissed: false, blockedSince: null, wakeRounds: 0, lastReadAt: ago(MIN),
    },
  ],
  machines: MACHINES,
  chiefThreads: [
    { id: "coord-1", projectId: null, title: "Coordinator" },
    { id: "chief-p1", projectId: "p1" },
    { id: "chief-p2", projectId: "p2" },
    { id: "chief-p3", projectId: "p3" },
  ],
  coordinatorChief: { threadId: "coord-1", chief: { context: { tokens: 39_522, contextWindow: 960_000, compactAt: 367_000 } } },
  providers: {
    providers: [
      { id: "prov-1", providerId: "opencode-go", label: "OpenCode Go", baseUrl: "https://opencode.ai/inference/go/openai/v1", enabled: true, models: [{ id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" }] },
      { id: "prov-2", providerId: "minimax-cn", label: "MiniMax CN", baseUrl: "https://api.minimaxi.com/anthropic", api: "anthropic-messages", authHeader: false, apiKeyMask: "sk-api-****9012", enabled: true, models: [{ id: "MiniMax-M2.7", name: "MiniMax M2.7" }] },
    ],
  },
  modelSources: {
    sources: [
      { runtime: "claude", provider: "anthropic", providerLabel: "Anthropic", runnable: true, models: [
        { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", thinkingLevels: ["low", "medium", "high", "max"], thinkingDefault: "high" },
        { id: "claude-opus-5-6", name: "Claude Opus 5.6", thinkingLevels: ["low", "medium", "high", "max"], thinkingDefault: "high" },
      ] },
      { runtime: "codex", provider: "openai", providerLabel: "OpenAI", runnable: true, models: [{ id: "gpt-5.4", name: "GPT-5.4", thinkingLevels: ["low", "medium", "high"] }] },
      { runtime: "pi", provider: "opencode-go", providerLabel: "OpenCode Go", runnable: true, models: [{ id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", thinkingLevels: ["low", "high"], thinkingDefault: "high" }] },
      { runtime: "pi", provider: "minimax-cn", providerLabel: "MiniMax CN", runnable: true, models: [{ id: "MiniMax-M2.7", name: "MiniMax M2.7" }] },
    ],
  },
  routingSettings: {
    rules: [{ use: "coordinator", provider: "anthropic", modelId: "claude-sonnet-5-5", thinkingLevel: "high", machineId: null, updatedAt: 1 }],
    ruleIssues: [],
  },
  topModels: { models: [{ provider: "anthropic", modelId: "claude-sonnet-5-5", thinkingLevel: null }], updatedAt: 1 },
  skills: [
    { id: "s1", name: "diagnosing-bugs", description: "排查难复现的问题和性能回退", source: "github", enabled: true },
    { id: "s2", name: "write-release-notes", description: "按提交记录写更新日志", source: "team", enabled: true },
    { id: "s3", name: "design-review", description: "对照设计稿检查界面", source: "github", enabled: false },
  ],
};

const CARD = {
  kind: "ask_user_question",
  requestId: "ask-1",
  status: "pending",
  answers: null,
  questions: [
    {
      header: "登录方式",
      question: "通行密钥上线后，还保留密码登录吗？",
      options: [
        { label: "两种都留", description: "老用户不受影响，多维护一套表单", recommended: true },
        { label: "只留通行密钥", description: "更简单，换设备的用户要重新验证邮箱" },
        { label: "先灰度 10%", description: "一周后看成功率再决定" },
      ],
    },
    {
      header: "上线时间",
      question: "什么时候发布？",
      options: [{ label: "今天" }, { label: "周一早上" }],
    },
  ],
};

const said = (id: string, role: string, content: unknown, before: number) => ({ id, role, content, createdAt: ago(before) });
const dispatched = (id: string, title: string, before: number) =>
  said(`call-${id}`, "assistant", {
    kind: "toolcall",
    call: { id: `call-${id}`, name: "dispatch_task", arguments: { title }, result: { id }, startedAt: ago(before + 900), endedAt: ago(before) },
  }, before);

const ANSWER = `Safari 的问题找到了，已经分给助手去修。

原因在 \`form.tsx\`：按钮外面盖着一层透明的加载遮罩，Safari 不会让点击穿过去。

| 浏览器 | 改前 | 改后 |
|---|---|---|
| Safari 26 | 点不动 | 正常 |
| Chrome 142 | 正常 | 正常 |

\`\`\`ts
const overlay = loading() ? "auto" : "none";
\`\`\`

- 测试 312 项全部通过
- 截图和说明在成果里`;

const COORDINATOR = [
  said("u0", "user", "昨晚的测试怎么样？", 50 * MIN),
  said("a0", "assistant", "312 项通过，2 项没过，都在结账流程，卡在付款页超时。", 49 * MIN),
  said("u1", "user", "Safari 里登录按钮点不动，修一下。顺便给搜索结果加上高亮。\n\n![login.png](attachment:team-demo/shot-1.png)", 13 * MIN),
  dispatched("t-merge", "修复 Safari 里点不动的登录按钮", 12 * MIN),
  dispatched("t-run", "给搜索结果加上高亮", 11 * MIN),
  said("a1", "assistant", ANSWER, 10 * MIN),
];

const record = (sessionId: string, n: number, kind: string, payload: Record<string, unknown>) => ({
  sessionId, runEpoch: 1, oarSeq: n, globalSeq: n, at: ago((20 - n) * 15_000 + 5 * MIN), kind, payload,
});
const called = (sessionId: string, n: number, tool: string, input: Record<string, unknown>, output: string) => [
  record(sessionId, n, "tool", { callId: `c${n}`, stage: "started", tool, input }),
  record(sessionId, n + 1, "tool", { callId: `c${n}`, stage: "ended", tool, output, result: "ok", exitCode: 0 }),
];
const worker = (sessionId: string, request: string, reply: string) => [
  record(sessionId, 1, "user", { text: request }),
  record(sessionId, 2, "thinking", { content: { kind: "text", text: "先看表单和遮罩，再在 Safari 里复现。" } }),
  ...called(sessionId, 3, "read_file", { path: "src/login/form.tsx" }, "export function LoginForm() {}"),
  ...called(sessionId, 5, "edit", { path: "src/login/form.tsx", old_string: "pointerEvents: undefined", new_string: "pointerEvents: loading() ? 'auto' : 'none'" }, "ok"),
  ...called(sessionId, 7, "bash", { command: "pnpm test login" }, "312 passed (18.2s)"),
  record(sessionId, 9, "assistant", { text: reply }),
  record(sessionId, 10, "lifecycle", { event: "turn_ended", status: "completed" }),
];

const recordsOf = (sessionId: string) => {
  if (sessionId === "oar-t-merge") return worker(sessionId, "Safari 里登录按钮点不动", ANSWER);
  if (sessionId === "oar-t-run") return worker(sessionId, "给搜索结果加上高亮", "正在补键盘选择的测试。").slice(0, 7);
  if (sessionId === HELPER.id) return worker(sessionId, "找出登录按钮外面盖着什么", "是加载遮罩，加载结束后没有放开点击。");
  if (sessionId === "oar-t-ask") return worker(sessionId, "登录页改用通行密钥", "通行密钥已经能注册和登录，还差一个决定。");
  return [];
};
const recordsPage = (url: string) => {
  const records = recordsOf(/sessions\/([^/]+)\/records/.exec(url)?.[1] ?? "");
  return ok({ records, summary: {}, latestGlobalSeq: records.at(-1)?.globalSeq ?? 0 });
};

const HELPER = { id: "agent-123456", parentSessionId: "oar-t-merge", kind: "helper", runtime: "pi", status: "completed" };

const PROJECT_TALK = [
  said("pu", "user", "这周还剩什么没做完？", 3 * HOUR),
  said("pa", "assistant", "还剩两件：通行密钥登录等你定方案，搜索高亮正在写测试。", 3 * HOUR - MIN),
];

const REPORT = `结账耗时降下来了，主要省在付款页。

<script>
const [n, setN] = useState(200);
</script>
<Card title="每天能多成交多少">
  <Slider label="每天下单人数" value={n} min={50} max={1000} step={50} onChange={setN} />
  <Row><Stat label="原来成交" value={Math.round(n * 0.62)} /><Stat label="现在成交" value={Math.round(n * 0.71)} /></Row>
</Card>

<LineChart title="付款页耗时（秒）" x="day" y={["改前", "改后"]} data={[{day:"周一","改前":4.2,"改后":1.9},{day:"周二","改前":4.6,"改后":1.8},{day:"周三","改前":4.1,"改后":1.7},{day:"周四","改前":4.8,"改后":1.6}]} />
`;
PROJECT_TALK.push(said("pu2", "user", "结账现在快了多少？", 2 * HOUR), said("pa2", "assistant", REPORT, 2 * HOUR - MIN));

const PICTURE = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400"><rect width="640" height="400" fill="#e2ece7"/><rect x="170" y="56" width="300" height="288" rx="16" fill="#fff"/><rect x="200" y="88" width="120" height="16" rx="4" fill="#282828"/><rect x="200" y="130" width="240" height="34" rx="8" fill="#e8e8e4"/><rect x="200" y="186" width="240" height="34" rx="8" fill="#e8e8e4"/><rect x="200" y="268" width="240" height="38" rx="10" fill="#006046"/></svg>`;

const DAYS = Array.from({ length: 120 }, (_, i) => {
  const busy = Math.max(0, Math.round((1 + Math.sin(i / 3)) * 40 + (i % 7 < 5 ? 30 : -45))) * 1_000_000;
  return {
    date: iso(ago((119 - i) * DAY)).slice(0, 10),
    coordinator: Math.round(busy * 0.3), tasks: Math.round(busy * 0.6), outside: Math.round(busy * 0.1),
    input: Math.round(busy * 0.2), output: Math.round(busy * 0.05), cacheRead: Math.round(busy * 0.7), cacheWrite: Math.round(busy * 0.05),
    models: { "anthropic/claude-sonnet-5-5": Math.round(busy * 0.7), "openai/gpt-5.4": Math.round(busy * 0.3) },
    projects: { p1: Math.round(busy * 0.6), p2: Math.round(busy * 0.4) },
    machines: { m1: Math.round(busy * 0.1) },
    cost: busy / 20_000_000,
  };
});


const SEARCH_ENGINES = [
  ["tavily", "Tavily"], ["brave", "Brave Search"], ["exa", "Exa"], ["perplexity", "Perplexity"], ["serper", "Serper"],
  ["firecrawl", "Firecrawl"], ["bocha", "博查"], ["jina", "Jina"], ["searxng", "SearXNG"],
] as const;

export const NETWORK: Network = {
  "GET *api/bootstrap": ok(BOOTSTRAP),
  "GET *api/conversations/coord-1/messages*": ok({ messages: COORDINATOR }),
  "GET *api/conversations/chief-p2/messages*": ok({
    messages: [said("qu", "user", "把登录页改用通行密钥", 4 * MIN), said("ask-1", "assistant", JSON.stringify(CARD), 2 * MIN)],
  }),
  "GET *api/conversations/chief-p1/messages*": ok({ messages: PROJECT_TALK }),
  "GET *api/conversations/*": ok({ messages: [] }),
  "GET *api/todos/*/messages*": ok({ messages: [] }),
  "GET *api/todos/t-merge/design": ok({ pages: [{ fileName: "修复说明.html", kind: "page", current: { id: "v1", attachmentId: "page-1", seq: 1 } }] }),
  "GET *api/todos/*/design": ok({ pages: [] }),
  "GET *api/threads/*/design": ok({ pages: [{ fileName: "修复说明.html", kind: "page", current: { id: "v1", attachmentId: "page-1", seq: 1 } }] }),
  "GET *api/attachments/shot-1*": { status: 200, headers: { "content-type": "image/svg+xml" }, body: PICTURE },
  "GET *api/attachments/report-1*": { status: 200, headers: { "content-type": "application/pdf" }, body: atob(SAMPLES.pdf) },
  "GET *api/attachments/*": { status: 200, headers: { "content-type": "text/html" }, body: "<body style='font:15px -apple-system;padding:32px'><h1>修复说明</h1><p>登录按钮在 Safari 里恢复正常。</p></body>" },
  "GET *api/oar/sessions?kind=helper*": ok({ sessions: [HELPER] }),
  "GET *api/oar/sessions?*": ok({ sessions: [] }),
  "GET *api/oar/sessions/*/records*": (request) => recordsPage(request.url),
  "GET *api/oar/sessions/*/events*": stream,
  "GET *api/teams/team-demo/stream*": stream,
  "GET *api/teams/team-demo/drafts/*": ok({ content: "", updatedAt: 1 }),
  "PUT *api/teams/team-demo/drafts/*": ok({ content: "", updatedAt: 2 }),
  "GET *api/teams/team-demo/machine-enrollments": ok({ enrollments: [] }),
  "GET *api/teams/team-demo/machines/server/accounts": ok({ accounts: ACCOUNTS }),
  "GET *api/teams/team-demo/usage/daily*": ok({
    days: DAYS,
    models: [{ key: "anthropic/claude-sonnet-5-5", name: "Claude Sonnet 5.5", provider: "anthropic" }, { key: "openai/gpt-5.4", name: "GPT-5.4", provider: "openai" }],
    projects: [{ id: "p1", name: "小店" }, { id: "p2", name: "官网" }],
    machines: [{ id: "m1", name: "Mac Studio" }],
  }),
  "GET *api/teams/team-demo/usage/conversations*": ok({
    conversations: TODOS.slice(0, 4).map((todo, i) => ({ id: todo.id, kind: "task", title: todo.title, lastActivityAt: ago(i * HOUR), tokens: 42_000_000 / (i + 1), cost: 6.4 / (i + 1), models: [] })),
  }),
  "GET *api/teams/team-demo/memories": ok([
    { id: "mem-1", projectId: "p1", layer: "core", title: "发布前先看 Safari", content: "登录页在 Safari 里出过两次问题，发布前必须实测。", updatedAt: ago(2 * DAY) },
    { id: "mem-2", projectId: "p1", layer: "core", title: "结账用的支付渠道", content: "国内走微信和支付宝，海外走 Stripe。", updatedAt: ago(5 * DAY) },
    { id: "mem-3", projectId: null, layer: "core", title: "回复先给结论", content: "先一句话说结果，再列依据。", updatedAt: ago(9 * DAY) },
  ]),
  "GET *api/teams/team-demo/git-settings": ok({ branchPrefix: "cairn/", autoFixNewPrs: true, autoArchiveMerged: false }),
  "GET *api/teams/team-demo/worktrees": ok({
    worktrees: [
      { id: "tree-1", machineId: "m1", projectId: "p1", branch: "cairn/safari-sign-in", todoId: "t-merge", lastUsedAt: ago(20 * MIN), sizeBytes: 1.4e9 },
      { id: "tree-2", machineId: "m2", projectId: "p2", branch: "cairn/avif", todoId: null, lastUsedAt: ago(12 * DAY), sizeBytes: 9.1e8, onlyHere: true },
    ],
  }),
  "GET *api/teams/team-demo/projects*": ok(BOOTSTRAP.projects),
  "GET *api/projects/*/branches": ok({ defaultBranch: "main", branches: ["main", "release", "next"].map((name) => ({ name, isDefault: name === "main" })) }),
  "GET *api/teams/team-demo/web-search": ok({
    primaryProvider: null,
    fallbackOrder: SEARCH_ENGINES.map(([provider]) => provider),
    providers: SEARCH_ENGINES.map(([provider, label]) => ({
      provider, label, secretName: `WEB_${provider.toUpperCase()}`, configured: provider === "exa", hasApiKey: provider === "exa", enabled: true,
      requiresApiKey: provider !== "searxng", requiresBaseUrl: provider === "searxng", baseUrl: null,
    })),
  }),
  "GET *api/computers": ok({
    computers: [
      { id: "desk", kind: "desktop", state: "running", machine: { id: "m1", name: "Mac Studio", online: true } },
      { id: "web", kind: "browser", state: "running", activity: { title: "小店 登录", url: "https://shop.example.com/login" }, machine: { id: "m1", name: "Mac Studio", online: true } },
    ],
  }),
  "POST *api/teams/team-demo/computers/*/screen": ok({ path: "wss://cairn.test/screen", wsProtocols: [] }),
  "GET *api/schedules/activity*": ok({
    deliveries: [],
    runs: [
      { id: "run-3", scheduleId: "auto-1", triggerKind: "schedule", triggerKey: null, status: "completed", error: null, precheckOutput: null, createdAt: ago(10 * HOUR) },
      { id: "run-2", scheduleId: "auto-1", triggerKind: "schedule", triggerKey: null, status: "failed", error: "Claude session could not start: the computer was offline", precheckOutput: null, createdAt: ago(34 * HOUR) },
      { id: "run-1", scheduleId: "auto-1", triggerKind: "schedule", triggerKey: null, status: "skipped_running", error: null, precheckOutput: null, createdAt: ago(58 * HOUR) },
    ],
  }),
  "GET *api/schedules*": ok([
    { id: "auto-1", projectId: "p1", todoId: null, chiefThreadId: "chief-p1", kind: "cron", cron: "0 9 * * 1-5", prompt: "看一遍昨晚的报错，把新的问题分给助手", enabled: true, at: null, tz: "Asia/Shanghai", nextRunAt: NOW + 14 * HOUR, lastRunAt: ago(10 * HOUR), lastRunStatus: "ok", lastRunError: null, pausedReason: null, todo: null, thread: { title: "小店", projectName: "小店" } },
    { id: "auto-2", projectId: null, todoId: null, chiefThreadId: "coord-1", kind: "cron", cron: "0 18 * * 5", prompt: "汇总这周完成的任务", enabled: false, at: null, tz: "Asia/Shanghai", nextRunAt: null, lastRunAt: ago(5 * DAY), lastRunStatus: "ok", lastRunError: null, pausedReason: null, todo: null, thread: { title: "Coordinator", projectName: "Coordinator" } },
  ]),
  "GET *api/teams/team-demo/mcp-connectors": ok([{ id: "mcp-1", label: "browsermcp", transport: "stdio", command: "npx browsermcp" }]),
  "GET *api/teams/team-demo/github/connection": ok({ connected: true, login: "alexchen" }),
  "GET *api/teams/team-demo/github*": ok({ connected: true, login: "alexchen", configured: true, connection: { login: "alexchen" } }),
  "GET *api/teams/team-demo/composio*": ok({ connected: false, accounts: [] }),
  "GET *data/composio/toolkits.json": ok([]),
  "GET *api/teams/team-demo/global-instructions": ok({ content: "用中文回答，先给结论。" }),
  "GET *im/connections": ok({ connections: [{ id: "im-1", platform: "wechat", accountLabel: "Alex", status: "ready" }] }),
  "GET *im/pairing-requests": ok({ requests: [{ id: "r1", platform: "slack", senderId: "U1", senderName: "Sam", status: "pending" }] }),
  "GET *api/teams/team-demo/secrets": ok([
    { id: "sec-1", name: "STRIPE_KEY", delivery: "http", kind: "secret", description: "结账测试环境" },
    { id: "sec-2", name: "FEATURE_FLAG", delivery: "plaintext", kind: "env" },
  ]),
  "GET *api/teams/team-demo/voice/status": ok({
    sttAvailable: true,
    sttMachineId: "m-mac",
    cloudProviders: [
      { provider: "fish-audio", configured: false, defaultModel: "s2.1-pro-free", envKey: "TTS_FISH_AUDIO_API_KEY" },
      { provider: "gemini", configured: false, defaultModel: "gemini-3.8-flash-lite-tts", envKey: "TTS_GEMINI_API_KEY" },
    ],
    localRunners: [],
    systemTts: { available: true, engine: "macos-say" },
    activeVoice: { backend: "system", provider: "macos-say" },
  }),
  "GET *api/remote/routes": ok({ routes: [{ label: "局域网", url: "http://192.0.2.10:8787" }, { label: "Tailscale", url: "http://100.64.0.10:8787" }] }),
  "GET *api/remote/devices": ok([{ id: "d1", name: "MacBook Air", lastSeenAt: ago(HOUR) }, { id: "d2", name: "Office PC", lastSeenAt: ago(6 * DAY) }]),
  "GET *api/remote/tailscale": ok({ installed: true, running: true }),
  "GET *api/remote/tailnet/peers": ok({ peers: [] }),
  "GET *api/remote/lan/hosts": ok({ hosts: [] }),
  "POST *api/remote/pairing": { status: 201, body: { id: "g1", code: "PAIR-ME", expiresAt: NOW + 10 * MIN } },
  "GET *11434/api/tags": ok({ models: [{ name: "qwen3:8b" }] }),
};

export const SIGNED_IN = {
  [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "t", name: "Mac Studio" }),
  [STORAGE_KEYS.ONBOARDING_DONE]: "1",
};

const LOGIN = "POST *api/teams/team-demo/machines/server/accounts/*/login";
Object.assign(NETWORK, {
  [LOGIN]: { status: 202, body: { loginId: "login-1" } },
  "GET *machines/server/accounts/logins/login-1": ok({ state: "enter-code", url: "https://accounts.google.com/o/oauth2" }),
});

const changed = (over: Record<string, unknown>): Network => ({ "GET *api/bootstrap": ok({ ...BOOTSTRAP, ...over }) });
const MICROPHONE = { "cairn/native": { "Microphone.present": true, "Microphone.allowed": true, "Microphone.listen": true, "Microphone.take": new Uint8Array(3200), "Microphone.level": 0.5, "Microphone.rest": null } };
const BRIDGE = "http://127.0.0.1:4199";
const TRAY = { runner: "on", keepAwake: "system", lidClosedAvailable: true, activeHostId: "local", activeOrigin: "https://cairn.test" };
const RECAP = {
  windowHours: 5,
  totalTokens: 1_904_000,
  consumerCount: 2,
  accounts: [
    { accountId: "acc-claude-1", label: "主力", identity: "alex@example.com", windowName: "5h", windowDurationMs: 5 * HOUR, usedPercent: 100, resetsAt: iso(NOW + 2 * HOUR), weeklyLeftPercent: 38 },
    { accountId: "acc-claude-2", label: "备用", identity: "studio@example.com", windowName: "5h", windowDurationMs: 5 * HOUR, usedPercent: 100, resetsAt: iso(NOW + 3 * HOUR), weeklyLeftPercent: 61 },
  ],
  topConsumers: [
    { kind: "task", id: "t-merge", title: "修复 Safari 里点不动的登录按钮", seqNum: 25, model: "claude-opus-5-6", input: 158_000, output: 56_000, cacheRead: 816_000, cacheWrite: 0, totalTokens: 1_030_000, sharePercent: 54 },
    { kind: "coordinator", id: "coord-1", title: "Coordinator", model: "claude-sonnet-5-5", input: 85_000, output: 36_000, cacheRead: 753_000, cacheWrite: 0, totalTokens: 874_000, sharePercent: 46 },
  ],
};

export const TASK_APP = { name: "记账小本", command: "pnpm dev", setup: "pnpm install", cwd: "/w", machineId: "m1", sessionId: "oar-t-merge", offeredAt: NOW, startedAt: NOW, status: "running", port: 41877 };

const DESKTOP = {
  modules: { os: { homedir: () => "/nobody" }, "cairn/native": { "LocalHost.available": true, "LocalHost.start": async () => ({ url: BRIDGE, token: "bridge" }), "LocalHost.stop": async () => {} } },
  network: {
    [`GET ${BRIDGE}/host/boot`]: ok({ origin: "https://cairn.test", serverRunning: true, lastBootError: null }),
    [`POST ${BRIDGE}/host/remote-runner`]: ok({ origin: "https://cairn.test", serverRunning: false, lastBootError: null }),
    [`GET ${BRIDGE}/host/tray`]: ok(TRAY),
    [`GET ${BRIDGE}/host/events`]: ok(""),
    [`GET ${BRIDGE}/host/awake`]: ok({ mode: "off", runnerActive: true, active: false, keepAwake: "system" }),
    [`POST ${BRIDGE}/host/presence/window`]: ok({}),
  },
};

export const SITUATIONS: Record<Situation, Pick<OpenOptions, "storage" | "modules"> & { network?: Network }> = {
  "server-unreachable": {
    storage: {
      [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({ hostUrl: "https://cairn.test", data: BOOTSTRAP }),
      [STORAGE_KEYS.CACHE_MESSAGES]: JSON.stringify([{ conversationId: "coord-1", messages: COORDINATOR }]),
    },
    network: { "GET *api/bootstrap": { status: 503, body: {} }, "GET *api/conversations/*": { status: 503, body: {} } },
  },
  "another-computer-asks-to-join": {
    network: { "GET *api/teams/team-demo/machine-enrollments": ok({ enrollments: [{ enrollId: "enr-1", name: "Office PC", code: "ABCD-EFGH", createdAt: NOW, expiresAt: NOW + 5 * MIN }] }) },
  },
  "task-computer-offline": {
    network: {
      ...changed({ machines: MACHINES.map((one) => (one.id === "m1" ? { ...one, online: false, running: [], lastSeenAt: ago(HOUR) } : one)) }),
      "GET *api/oar/sessions/oar-t-merge/handoff-targets": ok({ targets: [{ machineId: "m2", name: "MacBook Air" }] }),
    },
  },
  "task-account-at-its-limit": {
    network: { "GET *api/oar/sessions/oar-t-merge": ok({ session: { id: "oar-t-merge", runtime: "claude", status: "rate_limited", machineId: "m1", account: { vendor: "claude", accountId: "acc-claude-1" } } }) },
  },
  "task-waits-for-quota": {
    network: {
      ...changed({
        todos: TODOS.map((one) => (one.id === "t-merge" ? { ...one, section: "working", phase: "building", quotaWait: { kind: "quota", providerId: "claude", modelId: "claude-sonnet-5-5", probeAt: NOW + HOUR, userResumeAt: NOW + HOUR } } : one)),
        machines: MACHINES.map((one) => (one.id === "m1" ? { ...one, capabilities: { ...one.capabilities, accounts: { ...ACCOUNTS, claude: { ...ACCOUNTS.claude, accounts: ACCOUNTS.claude.accounts.slice(0, 1) } } } } : one)),
      }),
      "GET *api/oar/sessions/oar-t-merge": ok({ session: { id: "oar-t-merge", runtime: "claude", status: "rate_limited", machineId: "m1", account: { vendor: "claude", accountId: "acc-claude-1" } } }),
    },
  },
  "every-account-at-its-limit": {
    network: {
      "GET *api/conversations/coord-1/messages*": ok({
        messages: [...COORDINATOR, said("ex-1", "system", JSON.stringify({ kind: "quota_exhausted", machineId: "m1", machineName: "Mac Studio", vendor: "claude", pausedTasks: 2, earliestResetAt: iso(NOW + 2 * HOUR), recap: RECAP }), MIN)],
      }),
    },
  },
  "agent-asks-for-a-key": {
    network: {
      "GET *api/conversations/coord-1/messages*": ok({
        messages: [...COORDINATOR, said("key-1", "assistant", { kind: "request_secret", requestId: "key-1", status: "waiting", askedFor: [], name: "TAVILY_API_KEY", label: "Tavily", engine: "tavily", projectId: null, description: "用来联网搜索，在 app.tavily.com 领取，有免费额度。" }, MIN)],
      }),
    },
  },
  "answer-needs-you": {
    network: {
      "GET *api/conversations/coord-1/messages*": ok({
        messages: [
          ...COORDINATOR,
          said("mk-u", "user", "登录检查的结果页做好了吗？", 3 * MIN),
          said("mk-a", "assistant", "做好了，名称在左，结果在右，没通过的排在最前。\n\n有一处想听你的：五项现在全部列出，通过的也列，用户多的时候会嫌长。<mark>要不要改成**有问题的才展开**，通过的收成一行？</mark>", 2 * MIN),
          said("quick-replies-mk", "system", JSON.stringify({ kind: "quick_replies", stepId: "mk", replies: ["改成只展开有问题的", "保持全部列出"] }), 2 * MIN),
        ],
      }),
    },
  },
  "answer-with-a-pdf": {
    // The tool that parts a PDF is part of macOS; the walk also runs on other systems.
    modules: { process: { run: async (_command: string, args: string[]) => writeFile(`${args.at(-1)}/0.pdf`, Uint8Array.from(atob(SAMPLES.pdf), (c) => c.charCodeAt(0))) } },
    network: {
      "GET *api/conversations/coord-1/messages*": ok({
        messages: [
          ...COORDINATOR,
          said("pdf-u", "user", "整理一份季度报告", 3 * MIN),
          said("pdf-a", "assistant", "季度报告写好了，共两页。\n\n![季度报告.pdf](attachment:team-demo/report-1.pdf)", 2 * MIN),
        ],
      }),
    },
  },
  "agent-asks-for-code": {
    network: {
      "GET *api/conversations/coord-1/messages*": ok({
        messages: [...COORDINATOR, said("code-1", "assistant", { kind: "request_project_code", requestId: "code-1", status: "waiting", askedFor: [], projectId: "p3", projectName: "读书笔记", description: "要改「按作者归类」这一页，得先看到现在的代码。" }, MIN)],
      }),
    },
  },
  "agent-asks-for-takeover": {
    network: {
      "GET *api/conversations/coord-1/messages*": ok({
        messages: [
          ...COORDINATOR,
          said("tk-1", "assistant", { kind: "toolcall", call: { name: "request_takeover", arguments: { reason: "登录 GitHub 完成验证" }, startedAt: NOW - MIN } }, MIN),
        ],
      }),
    },
  },
  "task-asks-approval": {
    network: {
      "GET *api/conversations/coord-1/messages*": ok({
        messages: [
          ...COORDINATOR,
          said(
            "ap-1",
            "assistant",
            {
              kind: "ask_user_question",
              requestId: "ap-1",
              status: "pending",
              answers: null,
              todoId: "t-merge",
              questions: [
                {
                  header: "需要同意",
                  question: "运行一条会改动线上数据的命令",
                  command: "pnpm db:migrate --target production",
                  options: [
                    { label: "批准执行", decision: "allow-once" },
                    { label: "不执行", decision: "refuse" },
                  ],
                },
              ],
            },
            MIN,
          ),
        ],
      }),
    },
  },
  "runtime-tells-more": runtimeTellsMore({ bootstrap: BOOTSTRAP, machines: MACHINES, records: recordsOf, page: recordsPage }),
  "just-updated": { storage: { [STORAGE_KEYS.APP_VERSION]: "0.0.1" }, modules: { "nsh/updater": { shellInfo: { version: "0.2.0", build: 2, nshVersion: "0.10.0", packages: false } } } },
  "speech-model-unavailable": {
    modules: MICROPHONE,
    network: { "POST *api/teams/team-demo/transcriptions/session": { status: 503, body: { error: "No online runner supports voice transcription", code: "no_capable_runner", fallback: "system-speech" } } },
  },
  "system-speech": { modules: MICROPHONE, storage: { [STORAGE_KEYS.VOICE_PREFS]: JSON.stringify({ engine: "system", triggerMode: "both", soundCue: true }) } },
  "nothing-connected": {
    network: {
      "GET *api/teams/team-demo/mcp-connectors/composio": ok({ configured: false }),
      "GET *im/connections": ok({ connections: [] }),
      "POST *im/wechat/login": ok({ loginId: "wx-1", qr: "https://weixin.qq.com/x/example", expiresAt: NOW + 5 * MIN }),
      "GET *im/wechat/login/wx-1": ok({ status: "pending" }),
      "GET *api/teams/team-demo/mcp-connectors/github": ok({ available: true, connectionReady: false }),
      "POST *mcp-connectors/github/device": ok({ attemptId: "gh-1", userCode: "WXYZ-1234", verificationUri: "https://github.com/login/device" }),
      "POST *mcp-connectors/github/device/gh-1": ok({ status: "pending" }),
    },
  },
  "desktop-app": DESKTOP,
  "task-made-an-app": {
    storage: { [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "t", name: "Mac Studio", runsTasksHere: true }) },
    modules: DESKTOP.modules,
    network: {
      ...DESKTOP.network,
      [`GET ${BRIDGE}/host/tray`]: ok({ ...TRAY, machineId: "m1" }),
      ...changed({ todos: TODOS.map((one) => (one.id === "t-merge" ? { ...one, app: TASK_APP } : one)) }),
    },
  },
  "task-archived": {
    network: {
      ...changed({
        todos: [
          ...TODOS,
          task("t-arch", "历史回归排查", "p1", "resolved", "done", 240, { archivedAt: iso(ago(3 * DAY)) }),
        ],
      }),
    },
  },
};
