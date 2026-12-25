import type { OpenOptions, StubResponse } from "nsh/test";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;
type Machine = { id: string; capabilities: Record<string, unknown> };
type Row = { oarSeq: number };

const DAY = 24 * 3_600_000;
const ok = (body: unknown): StubResponse => ({ status: 200, body });

export const LEVEL_DETAILS = [
  { id: "low", label: "Low", description: "很快回答，适合小改动和提问" },
  { id: "medium", label: "Medium", description: "速度和深度各一半，适合日常任务" },
  { id: "high", label: "High", description: "想得更久，适合跨文件的改动" },
  { id: "max", label: "Max", description: "想得最久，用在最难的问题上" },
];
export const TIER_DETAILS = [{ id: "fast", label: "Fast", description: "速度约 1.5 倍，额度消耗约 2 倍" }];
export const INSTALLING = {
  stageIndex: 1,
  totalStages: 2,
  step: "download",
  phase: "progress",
  completed: 41_943_040,
  total: 88_080_384,
  unit: "bytes",
  message: "正在下载 Codex 0.178.0",
};
export const RESETS = {
  available: 2,
  resets: [
    { id: "rs-2", status: "available", expiresAt: Date.now() + 20 * DAY },
    { id: "rs-1", status: "available", expiresAt: Date.now() + 6 * DAY },
  ],
};
export const ASKED = {
  type: "approval_requested",
  requestId: "ap-1",
  action: {
    title: "运行一条会改动线上数据的命令",
    kind: "execute",
    toolCallId: "c9",
    toolName: "bash",
    input: { command: "pnpm db:migrate --target production" },
  },
  options: [
    { optionId: "once", label: "只允许这一次", kind: "allow_once" },
    { optionId: "always", label: "这个任务里都允许", kind: "allow_always" },
    { optionId: "no", label: "拒绝", kind: "reject_once" },
  ],
};

export function runtimeTellsMore(world: {
  bootstrap: Record<string, unknown>;
  machines: readonly unknown[];
  records: (sessionId: string) => readonly unknown[];
  page: (url: string) => StubResponse;
}): { network: Network } {
  const machines = (world.machines as Machine[]).map((one) => {
    if (one.id !== "m1") return one;
    const { runtimes, accounts } = one.capabilities as {
      runtimes: { runtime: string }[];
      accounts: Record<string, { accounts: object[] }>;
    };
    return {
      ...one,
      capabilities: {
        ...one.capabilities,
        runtimes: runtimes.map((runtime) => (runtime.runtime === "codex" ? { ...runtime, progress: INSTALLING } : runtime)),
        accounts: {
          ...accounts,
          codex: {
            ...accounts.codex,
            accounts: accounts.codex!.accounts.map((account) => ({ ...account, limitResets: RESETS })),
          },
        },
      },
    };
  });
  const { sources } = world.bootstrap.modelSources as { sources: { provider: string; models: object[] }[] };
  const modelSources = {
    sources: sources.map((source) =>
      source.provider === "anthropic"
        ? {
            ...source,
            models: source.models.map((model) => ({
              ...model,
              thinkingDetails: LEVEL_DETAILS,
              serviceTierDetails: TIER_DETAILS,
            })),
          }
        : source,
    ),
  };
  const asked = () => {
    const rows = world.records("oar-t-run") as Row[];
    const last = rows.at(-1)!;
    return [...rows, { ...last, oarSeq: last.oarSeq + 1, globalSeq: last.oarSeq + 1, kind: "approval", payload: ASKED }];
  };
  return {
    network: {
      "GET *api/bootstrap": ok({ ...world.bootstrap, machines, modelSources }),
      "GET *api/oar/sessions/*/records*": (request) =>
        request.url.includes("/oar-t-run/")
          ? ok({ records: asked(), summary: {}, latestGlobalSeq: asked().length })
          : world.page(request.url),
    },
  };
}
