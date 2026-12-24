import { OAR_MANAGED_HARNESSES } from './oar-harnesses.js';
import { MODEL_SOURCE_RUNTIMES, type ModelSourceRuntime } from './records/model-source.js';
import { PROVIDER_PRESET_IDS } from './records/provider.js';
import { PROVIDER_PRESET_GROUP, SUBSCRIPTION_PRESET_IDS } from './records/provider-presets.js';

export const RUNTIME_PARITY_COLUMNS = [
  'quota',
  'isolatedHome',
  'signInCarryOver',
  'ownerMcp',
  'modelList',
  'failureAction',
  'quotaWait',
  'taskRuntime',
  'coordinator',
  'usagePopover',
] as const;
export type RuntimeParityColumn = (typeof RUNTIME_PARITY_COLUMNS)[number];

export const PARITY_STATES = ['same', 'gap', 'n/a'] as const;
export type ParityState = (typeof PARITY_STATES)[number];

export const QUOTA_SOURCES = ['vendor-windows', 'vendor-balance', 'cairn-count', 'none'] as const;
export type QuotaSource = (typeof QUOTA_SOURCES)[number];

export interface ParityCell {
  state: ParityState;
  detail: string;
  owner?: string;
}

export interface RuntimeParityRow {
  id: string;
  label: string;
  group: 'runtime' | 'subscription' | 'api';
  runtime?: ModelSourceRuntime;
  presetId?: (typeof PROVIDER_PRESET_IDS)[number];
  quotaSource: QuotaSource;
  cells: Record<RuntimeParityColumn, ParityCell>;
}

const same = (detail: string): ParityCell => ({ state: 'same', detail });
const na = (detail: string): ParityCell => ({ state: 'n/a', detail });
const gap = (detail: string, owner: string): ParityCell => ({ state: 'gap', detail, owner });

const ISOLATION_OWNER = 'coordinator-browser-proactive';
const SHARED_FAILURE = same(
  'classifyAgentFailure names the cause; server-notice offers one action',
);
const SHARED_WAIT = same(
  'quota-wait pauses until the reset; a long wait falls back by model-fallback',
);
const SHARED_QUOTA_COUNT = same(
  'the vendor has no first-party usage endpoint; shows the runs and rate limits Cairn recorded',
);
const SERVER_STORED_API_KEY = same(
  'static API keys stored sealed on the server and injected per run',
);
const RUNNER_NATIVE_SIGN_IN = same(
  'signed in once per runner host; stored and refreshed natively on the runner, never copied from the server',
);
const SHARED_POPOVER = same(
  'engine from the turn record, model from the catalog, tokens in k/M/B, cache hit as the cache-read share',
);

function runtimeCells(input: {
  quota: ParityCell;
  modelList: string;
  coordinator: ParityCell;
  isolation?: ParityCell;
  usagePopover?: ParityCell;
}): Record<RuntimeParityColumn, ParityCell> {
  return {
    quota: input.quota,
    isolatedHome:
      input.isolation ?? gap('isolated task-step HOMEs belong to that lane', ISOLATION_OWNER),
    signInCarryOver: RUNNER_NATIVE_SIGN_IN,
    ownerMcp: gap(
      'reading MCP servers from the owner real HOME belongs to that lane',
      ISOLATION_OWNER,
    ),
    modelList: same(input.modelList),
    failureAction: SHARED_FAILURE,
    quotaWait: SHARED_WAIT,
    taskRuntime: same('runs as a task step on a runner'),
    coordinator: input.coordinator,
    usagePopover: input.usagePopover ?? SHARED_POPOVER,
  };
}

const apiCells = (quota: ParityCell): Record<RuntimeParityColumn, ParityCell> => ({
  quota,
  isolatedHome: na('an API provider runs no harness on this machine, so it has no agent home'),
  signInCarryOver: SERVER_STORED_API_KEY,
  ownerMcp: na('an API provider runs no agent, so it reads no MCP configuration'),
  modelList: same('the provider catalog or /models'),
  failureAction: SHARED_FAILURE,
  quotaWait: SHARED_WAIT,
  taskRuntime: same('serves task steps as a pi model provider'),
  coordinator: same('can be the Coordinator model source'),
  usagePopover: SHARED_POPOVER,
});

const CLI_NOT_COORDINATOR = na('a CLI runtime is not a Coordinator model source');

export const RUNTIME_PARITY: readonly RuntimeParityRow[] = [
  {
    id: 'pi',
    label: 'pi',
    group: 'runtime',
    runtime: 'pi',
    quotaSource: 'cairn-count',
    cells: runtimeCells({
      quota: same(
        'a provider with a first-party usage endpoint shows its windows or balance; otherwise Cairn records',
      ),
      modelList: 'pi catalog and the provider /models',
      coordinator: same('the Coordinator runs through a pi provider binding'),
    }),
  },
  {
    id: 'claude-code',
    label: 'Claude subscription',
    group: 'runtime',
    runtime: 'claude-code',
    quotaSource: 'vendor-windows',
    cells: runtimeCells({
      quota: same(
        'Anthropic usage endpoint and rate-limit notices, as five-hour and weekly windows',
      ),
      modelList: 'upstream model list after OAuth, pickable',
      coordinator: na(
        'the Claude Code runtime itself is not a Coordinator model source; the subscription is, as an API provider',
      ),
      usagePopover: same(
        'Claude Code engine, tokens summed from each step modelUsage, cache hit as the cache-read share',
      ),
    }),
  },
  {
    id: 'devin',
    label: 'Devin subscription',
    group: 'runtime',
    runtime: 'devin',
    quotaSource: 'cairn-count',
    cells: runtimeCells({
      quota: SHARED_QUOTA_COUNT,
      modelList: 'upstream model list, pickable',
      coordinator: CLI_NOT_COORDINATOR,
      usagePopover: same(
        'Devin engine, tokens from ACP prompt usage, cache hit from cachedReadTokens',
      ),
    }),
  },
  {
    id: 'antigravity',
    label: 'Antigravity subscription',
    group: 'runtime',
    runtime: 'antigravity',
    quotaSource: 'vendor-windows',
    cells: runtimeCells({
      quota: same(
        'the antigravity usage command on the runner, as Gemini five-hour and weekly windows',
      ),
      modelList: 'the model list probed on the runner',
      coordinator: CLI_NOT_COORDINATOR,
      usagePopover: same(
        'Antigravity engine, tokens from ACP prompt usage, cache hit from cachedReadTokens',
      ),
    }),
  },
  {
    id: 'acp',
    label: 'ACP',
    group: 'runtime',
    runtime: 'acp',
    quotaSource: 'none',
    cells: {
      quota: same('local ACP CLI subscription or provider-managed quota'),
      isolatedHome: same('runner-local ACP agent subprocess with inherited user credentials'),
      signInCarryOver: RUNNER_NATIVE_SIGN_IN,
      ownerMcp: same(
        'Cairn host-tools bridge passed via ACP session/new and session/load mcpServers',
      ),
      modelList: same('discovered from ACP session/new configOptions and availableModels'),
      failureAction: SHARED_FAILURE,
      quotaWait: SHARED_WAIT,
      taskRuntime: same('runs as a task step on a runner with matching ACP agent'),
      coordinator: same('runs as a Coordinator runtime when configured on the host'),
      usagePopover: same('ACP engine, model from ACP catalog, tokens from ACP usage_update'),
    },
  },
  {
    id: 'openai-codex',
    label: 'ChatGPT subscription',
    group: 'subscription',
    presetId: 'openai-codex',
    quotaSource: 'vendor-windows',
    cells: runtimeCells({
      quota: same('the ChatGPT usage endpoint, as five-hour and weekly windows'),
      modelList: 'the Codex model list after sign-in',
      coordinator: same('the Codex sign-in is used as a pi provider'),
    }),
  },
  {
    id: 'github-copilot',
    label: 'GitHub Copilot subscription',
    group: 'subscription',
    presetId: 'github-copilot',
    quotaSource: 'cairn-count',
    cells: runtimeCells({
      quota: same('GitHub publishes no Copilot usage endpoint, so Cairn records'),
      modelList: 'the Copilot model list after sign-in',
      coordinator: same('the Copilot sign-in is used as a pi provider'),
    }),
  },
  {
    id: 'opencode',
    label: 'OpenCode Zen',
    group: 'subscription',
    presetId: 'opencode',
    quotaSource: 'cairn-count',
    cells: runtimeCells({
      quota: same('Zen balance lives only in the console page; the API has no balance endpoint'),
      modelList: 'the OpenCode model catalog',
      coordinator: same('used as a pi provider'),
    }),
  },
  {
    id: 'opencode-go',
    label: 'OpenCode Go',
    group: 'subscription',
    presetId: 'opencode-go',
    quotaSource: 'vendor-windows',
    cells: runtimeCells({
      quota: same('the official usage endpoint meters: five-hour, weekly and monthly'),
      modelList: 'the OpenCode Go model catalog',
      coordinator: same('used as a pi provider'),
    }),
  },
  {
    id: 'kimi-coding',
    label: 'Kimi For Coding',
    group: 'subscription',
    presetId: 'kimi-coding',
    quotaSource: 'cairn-count',
    cells: runtimeCells({
      quota: same('the Kimi For Coding plan has no usage endpoint, so Cairn records'),
      modelList: 'the plan model list',
      coordinator: same('used as a pi provider'),
    }),
  },
  {
    id: 'qwen-token-plan',
    label: 'Qwen Token Plan',
    group: 'subscription',
    presetId: 'qwen-token-plan',
    quotaSource: 'cairn-count',
    cells: runtimeCells({
      quota: same('the Qwen Token Plan has no usage endpoint, so Cairn records'),
      modelList: 'the plan model list',
      coordinator: same('used as a pi provider'),
    }),
  },
  {
    id: 'qwen-token-plan-cn',
    label: 'Qwen Token Plan CN',
    group: 'subscription',
    presetId: 'qwen-token-plan-cn',
    quotaSource: 'cairn-count',
    cells: runtimeCells({
      quota: same('the Qwen Token Plan has no usage endpoint, so Cairn records'),
      modelList: 'the plan model list',
      coordinator: same('used as a pi provider'),
    }),
  },
  {
    id: 'qwen-token-plan-individual',
    label: 'Qwen Token Plan Individual',
    group: 'subscription',
    presetId: 'qwen-token-plan-individual',
    quotaSource: 'cairn-count',
    cells: runtimeCells({
      quota: same('the Qwen Token Plan has no usage endpoint, so Cairn records'),
      modelList: 'the plan model list',
      coordinator: same('used as a pi provider'),
    }),
  },
  {
    id: 'xiaomi-token-plan-ams',
    label: 'Xiaomi Token Plan AMS',
    group: 'subscription',
    presetId: 'xiaomi-token-plan-ams',
    quotaSource: 'cairn-count',
    cells: runtimeCells({
      quota: same('the Xiaomi Token Plan has no usage endpoint, so Cairn records'),
      modelList: 'the plan model list',
      coordinator: same('used as a pi provider'),
    }),
  },
  {
    id: 'xiaomi-token-plan-cn',
    label: 'Xiaomi Token Plan CN',
    group: 'subscription',
    presetId: 'xiaomi-token-plan-cn',
    quotaSource: 'cairn-count',
    cells: runtimeCells({
      quota: same('the Xiaomi Token Plan has no usage endpoint, so Cairn records'),
      modelList: 'the plan model list',
      coordinator: same('used as a pi provider'),
    }),
  },
  {
    id: 'xiaomi-token-plan-sgp',
    label: 'Xiaomi Token Plan SGP',
    group: 'subscription',
    presetId: 'xiaomi-token-plan-sgp',
    quotaSource: 'cairn-count',
    cells: runtimeCells({
      quota: same('the Xiaomi Token Plan has no usage endpoint, so Cairn records'),
      modelList: 'the plan model list',
      coordinator: same('used as a pi provider'),
    }),
  },
  {
    id: 'z-ai-coding-cn',
    label: 'Z.AI Coding CN',
    group: 'subscription',
    presetId: 'z-ai-coding-cn',
    quotaSource: 'cairn-count',
    cells: runtimeCells({
      quota: same('the Z.AI coding plan has no usage endpoint, so Cairn records'),
      modelList: 'the plan model list',
      coordinator: same('used as a pi provider'),
    }),
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    group: 'api',
    presetId: 'openrouter',
    quotaSource: 'vendor-balance',
    cells: apiCells(
      same('GET /api/v1/key limit and limit_remaining: a credit window or a balance'),
    ),
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    group: 'api',
    presetId: 'deepseek',
    quotaSource: 'vendor-balance',
    cells: apiCells(same('the GET /user/balance account balance')),
  },
  {
    id: 'moonshotai',
    label: 'Moonshot AI',
    group: 'api',
    presetId: 'moonshotai',
    quotaSource: 'vendor-balance',
    cells: apiCells(same('the GET /v1/users/me/balance account balance')),
  },
  {
    id: 'moonshotai-cn',
    label: 'Moonshot AI CN',
    group: 'api',
    presetId: 'moonshotai-cn',
    quotaSource: 'vendor-balance',
    cells: apiCells(same('the GET /v1/users/me/balance account balance')),
  },
];

const EXPLICIT_PARITY_IDS = new Set(RUNTIME_PARITY.map((row) => row.id));
for (const harness of OAR_MANAGED_HARNESSES) {
  if (EXPLICIT_PARITY_IDS.has(harness.id)) continue;
  (RUNTIME_PARITY as RuntimeParityRow[]).push({
    id: harness.id,
    label: harness.label,
    group: 'runtime',
    runtime: harness.id as ModelSourceRuntime,
    quotaSource: 'none',
    cells: {
      quota: same(`local ${harness.label} CLI subscription or provider-managed quota`),
      isolatedHome: same(`OAR-managed ${harness.label} CLI execution environment`),
      signInCarryOver: same(`reuses local ${harness.label} CLI credentials`),
      ownerMcp: same('Cairn MCP bridge passed via OAR SessionOptions'),
      modelList: same(`reported by machine runner probe for ${harness.label}`),
      failureAction: same('OAR session status + quota/auth failure classification'),
      quotaWait: same('universal SessionStatus->TodoPhase and provider cooldown'),
      taskRuntime: same(`fail-closed OAR worker dispatch on ${harness.label}`),
      coordinator: same(`OAR-managed ${harness.label} runtime`),
      usagePopover: na(`no vendor usage API configured for ${harness.label}`),
    },
  });
}

const BY_ID = new Map(RUNTIME_PARITY.map((row) => [row.id, row]));

export function parityRow(id: string): RuntimeParityRow | undefined {
  return BY_ID.get(id);
}

export const REQUIRED_PARITY_IDS: readonly string[] = [
  ...MODEL_SOURCE_RUNTIMES,
  ...SUBSCRIPTION_PRESET_IDS,
];

export interface ParityDefect {
  id: string;
  column?: RuntimeParityColumn;
  problem: string;
}

export function parityDefects(rows: readonly RuntimeParityRow[] = RUNTIME_PARITY): ParityDefect[] {
  const defects: ParityDefect[] = [];
  const seen = new Set(rows.map((row) => row.id));
  for (const id of REQUIRED_PARITY_IDS) {
    if (!seen.has(id)) defects.push({ id, problem: 'missing parity row' });
  }
  for (const row of rows) {
    if (!QUOTA_SOURCES.includes(row.quotaSource)) {
      defects.push({ id: row.id, problem: `unknown quota source ${row.quotaSource}` });
    }
    for (const column of RUNTIME_PARITY_COLUMNS) {
      const cell = row.cells[column];
      if (cell === undefined) {
        defects.push({ id: row.id, column, problem: 'missing cell' });
        continue;
      }
      if (cell.detail.trim() === '') {
        defects.push({ id: row.id, column, problem: 'empty detail' });
      }
      if (cell.state === 'gap' && (cell.owner ?? '').trim() === '') {
        defects.push({ id: row.id, column, problem: 'gap without owner' });
      }
    }
  }
  return defects;
}

export function missingPresetGroups(
  groups: Readonly<Record<string, string>> = PROVIDER_PRESET_GROUP,
): string[] {
  return PROVIDER_PRESET_IDS.filter((id) => groups[id] === undefined);
}
