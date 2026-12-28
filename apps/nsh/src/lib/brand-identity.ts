const ACP_PROVIDER_PREFIX = "acp:";

const FAMILY_BY_MODEL_ID: readonly (readonly [string, RegExp])[] = [
  ["doubao", /^doubao(?:-|$)/],
  ["claude", /claude/],
  ["devin", /^(devin|swe-)/],
  ["gemini", /gemini/],
  ["grok", /grok/],
  ["openai", /^(gpt|o\d|codex|chatgpt)/],
  ["deepseek", /deepseek/],
  ["minimax", /minimax/],
  ["qwen", /qwen/],
  ["zhipu", /^(glm|chatglm|zhipu)/],
  ["moonshot", /^(kimi|moonshot)/],
  ["mistral", /^(mistral|codestral|pixtral|ministral)/],
  ["xiaomimimo", /^(mimo|xiaomi)/],
  ["hunyuan", /^(hy\d|hunyuan)/],
  ["nvidia", /^(nemotron|nvidia)/],
  ["microsoft", /^(mai-|phi-?\d)/],
  ["stepfun", /^step-?\d/],
  ["longcat", /^longcat/],
];

const FAMILY_BY_VENDOR: readonly (readonly [string, RegExp])[] = [
  ["claude", /^anthropic/],
  ["openai", /^openai/],
  ["gemini", /^(google|gemini)/],
  ["grok", /^(xai|grok)/],
  ["deepseek", /^deepseek/],
  ["minimax", /^minimax/],
  ["qwen", /^(qwen|dashscope|alibaba)/],
  ["zhipu", /^(zhipu|glm|bigmodel)/],
  ["moonshot", /^(moonshot|kimi)/],
  ["mistral", /^mistral/],
  ["xiaomimimo", /^(xiaomi|mimo)/],
  ["hunyuan", /^(tencent|hunyuan)/],
  ["nvidia", /^nvidia/],
  ["microsoft", /^(microsoft|azure)/],
  ["stepfun", /^stepfun/],
  ["longcat", /^(longcat|meituan)/],
];

const PRESET_MARK: Record<string, string> = {
  "ollama-local": "ollama",
  "github-copilot": "github-copilot",
  "openai-codex": "openai",
  xai: "xai",
  "amazon-bedrock": "bedrock",
  "ant-ling": "antgroup",
  anthropic: "anthropic",
  baseten: "baseten",
  cerebras: "cerebras",
  "cloudflare-ai-gateway": "cloudflare",
  "cloudflare-workers-ai": "cloudflare",
  deepseek: "deepseek",
  fireworks: "fireworksai",
  google: "google",
  "google-vertex": "vertexai",
  groq: "groq",
  huggingface: "huggingface",
  "kimi-coding": "moonshot",
  minimax: "minimax",
  "minimax-cn": "minimax",
  mistral: "mistral",
  moonshotai: "moonshot",
  "moonshotai-cn": "moonshot",
  nvidia: "nvidia",
  openai: "openai",
  opencode: "opencode",
  "opencode-go": "opencode",
  openrouter: "openrouter",
  "qwen-token-plan": "qwen",
  "qwen-token-plan-cn": "qwen",
  "qwen-token-plan-individual": "qwen",
  together: "togetherai",
  "vercel-ai-gateway": "vercelaigateway",
  xiaomi: "xiaomimimo",
  "xiaomi-token-plan-ams": "xiaomimimo",
  "xiaomi-token-plan-cn": "xiaomimimo",
  "xiaomi-token-plan-sgp": "xiaomimimo",
  "z-ai": "zhipu",
  "z-ai-coding-cn": "zhipu",
};

export type BrandRef = { kind: "mark"; key: string } | { kind: "harness"; key: string } | { kind: "box" };

function acpAgentId(provider: string): string | null {
  return provider.startsWith(ACP_PROVIDER_PREFIX) && provider.length > ACP_PROVIDER_PREFIX.length
    ? provider.slice(ACP_PROVIDER_PREFIX.length)
    : null;
}

export function modelBrand(ref: { provider?: string | null; modelId: string }): BrandRef {
  const raw = ref.modelId.trim();
  const slash = raw.indexOf("/");
  const modelId = (slash > 0 ? raw.slice(slash + 1) : raw).toLowerCase();
  const vendor = (ref.provider ?? (slash > 0 ? raw.slice(0, slash) : "")).trim().toLowerCase();
  const doubao = (acpAgentId(vendor) ?? vendor) === "doubao";
  const id = doubao ? modelId.replace(/^person-/, "") : modelId;
  const family =
    FAMILY_BY_MODEL_ID.find(([, pattern]) => pattern.test(id))?.[0] ??
    FAMILY_BY_VENDOR.find(([, pattern]) => pattern.test(vendor))?.[0] ??
    (doubao ? "doubao" : null);
  if (family === "doubao") return { kind: "harness", key: "doubao" };
  return family === null ? { kind: "box" } : { kind: "mark", key: family };
}

export function engineBrand(runtime: string | null | undefined): BrandRef {
  const norm = (runtime ?? "").trim().toLowerCase();
  if (!norm) return { kind: "box" };
  const agent = acpAgentId(norm);
  if (agent === "doubao") return { kind: "harness", key: "doubao" };
  if (agent === "kiro") return { kind: "harness", key: "kiro" };
  if (agent === "claude-agent-acp") return { kind: "mark", key: "claude" };
  if (agent?.endsWith("-acp")) return { kind: "harness", key: agent.slice(0, -4) };
  if (norm === "claude" || norm === "claude-code" || norm === "claude code") return { kind: "mark", key: "claude" };
  if (norm === "devin") return { kind: "mark", key: "devin" };
  if (norm === "antigravity" || norm === "antigravity-acp") return { kind: "mark", key: "antigravity" };
  if (norm === "gemini") return { kind: "mark", key: "gemini" };
  if (norm === "codex") return { kind: "mark", key: "openai" };
  if (norm === "pi" || norm === "cairn") return { kind: "mark", key: "pi" };
  if (norm === "opencode" || norm === "opencode-go") return { kind: "mark", key: "opencode" };
  if (norm === "minimax-code") return { kind: "mark", key: "minimax" };
  return { kind: "harness", key: norm };
}

export function sourceBrand(provider: string | null | undefined, runtime?: string | null): BrandRef {
  const key = (provider ?? "").trim().toLowerCase();
  const preset = key ? PRESET_MARK[key] : undefined;
  if (preset) return { kind: "mark", key: preset };
  if (key.startsWith("anthropic")) return { kind: "mark", key: "anthropic" };
  if (key.startsWith("opencode")) return { kind: "mark", key: "opencode" };
  return engineBrand(provider && acpAgentId(provider) ? provider : (runtime ?? provider));
}

export interface ExecutionIdentity {
  runtime?: string | null;
  provider?: string | null;
}

/**
 * Brand for a task/session execution. ACP executions carry the generic transport runtime (`"acp"`) and
 * name the concrete agent in `provider` (e.g. `"acp:doubao"`), so resolve through the provider when
 * runtime is empty or `"acp"` and through `engineBrand(runtime)` otherwise.
 */
export function executionBrand(execution?: ExecutionIdentity | null): BrandRef {
  const runtime = (execution?.runtime ?? "").trim();
  const provider = (execution?.provider ?? "").trim();
  if ((!runtime || runtime.toLowerCase() === "acp") && provider) {
    const brand = sourceBrand(provider, runtime || undefined);
    if (brand.kind !== "box") return brand;
  }
  return engineBrand(execution?.runtime);
}
