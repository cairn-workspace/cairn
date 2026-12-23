import type { CairnSkill } from "../api/types";

export interface ImConnectionRecord {
  id: string;
  platform: string;
  label: string;
  status: string;
}

export interface ImChannelRow {
  key: string;
  slug: string;
  name: string;
  connected: boolean;
  statusLabel: string;
  statusTone: "running" | "waiting" | "neutral";
  accountLabel: string;
  rawConnections: ImConnectionRecord[];
}

export interface SkillGroup {
  key: string;
  title: string;
  items: CairnSkill[];
}

const PLATFORM_META: Record<string, { slug: string; name: string }> = {
  slack: { slug: "slack", name: "Slack" },
  wechat: { slug: "wechat", name: "微信" },
  weixin: { slug: "wechat", name: "微信" },
  feishu: { slug: "feishu", name: "飞书" },
  lark: { slug: "feishu", name: "飞书" },
  telegram: { slug: "telegram", name: "Telegram" },
  discord: { slug: "discord", name: "Discord" },
};

function normalizeImPlatform(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower.includes("slack")) return "slack";
  if (lower.includes("wechat") || lower.includes("weixin")) return "wechat";
  if (lower.includes("feishu") || lower.includes("lark")) return "feishu";
  if (lower.includes("telegram")) return "telegram";
  if (lower.includes("discord")) return "discord";
  return lower || "im";
}

function statusMeta(status: string): { label: string; tone: "running" | "waiting" | "neutral" } {
  const s = status.trim().toLowerCase();
  if (s === "ready" || s === "connected" || s === "active" || s === "online") {
    return { label: "已连接", tone: "running" };
  }
  if (s === "pending" || s === "authorizing" || s === "waiting" || s === "qr") {
    return { label: "待确认", tone: "waiting" };
  }
  if (s === "error" || s === "failed" || s === "expired") {
    return { label: "需重新连接", tone: "waiting" };
  }
  return { label: status || "未连接", tone: "neutral" };
}

export function dedupeImChannels(connections: readonly ImConnectionRecord[]): ImChannelRow[] {
  const byPlatform = new Map<string, ImConnectionRecord[]>();
  for (const conn of connections) {
    const key = normalizeImPlatform(conn.platform);
    const list = byPlatform.get(key) ?? [];
    list.push(conn);
    byPlatform.set(key, list);
  }

  const orderedKeys: string[] = ["slack", "wechat"];
  for (const key of byPlatform.keys()) {
    if (!orderedKeys.includes(key)) orderedKeys.push(key);
  }

  return orderedKeys.map((key) => {
    const meta = PLATFORM_META[key] ?? { slug: key, name: key.toUpperCase() };
    const matched = byPlatform.get(key) ?? [];
    if (matched.length === 0) {
      return {
        key,
        slug: meta.slug,
        name: meta.name,
        connected: false,
        statusLabel: "未连接",
        statusTone: "neutral",
        accountLabel: "未连接",
        rawConnections: [],
      };
    }
    const primary =
      matched.find((c) => {
        const s = c.status.toLowerCase();
        return s === "ready" || s === "connected" || s === "active";
      }) ?? matched[0]!;
    const st = statusMeta(primary.status);
    const accountLabel =
      matched.length > 1
        ? `${primary.label} 等 ${matched.length} 个账号`
        : primary.label || meta.name;
    return {
      key,
      slug: meta.slug,
      name: meta.name,
      connected: true,
      statusLabel: st.label,
      statusTone: st.tone,
      accountLabel,
      rawConnections: matched,
    };
  });
}

function normalizeSkillSource(raw?: string | null): { key: string; title: string; order: number } {
  const clean = (raw ?? "").trim().toLowerCase();
  if (!clean) return { key: "installed", title: "已安装技能", order: 2 };
  if (clean === "builtin" || clean === "system" || clean === "built-in") {
    return { key: "builtin", title: "内置技能", order: 0 };
  }
  if (clean === "workspace" || clean === "project" || clean === "repo") {
    return { key: "project", title: "项目技能", order: 1 };
  }
  if (clean === "user" || clean === "local" || clean === "personal" || clean === "global") {
    return { key: "local", title: "个人技能", order: 2 };
  }
  if (clean === "github") return { key: "github", title: "GitHub 技能", order: 3 };
  return { key: clean, title: raw!.trim(), order: 3 };
}

export function groupSkillsBySource(skills: readonly CairnSkill[]): SkillGroup[] {
  const buckets = new Map<string, { title: string; order: number; items: CairnSkill[] }>();
  for (const skill of skills) {
    const meta = normalizeSkillSource(skill.source);
    const existing = buckets.get(meta.key);
    if (existing) existing.items.push(skill);
    else buckets.set(meta.key, { title: meta.title, order: meta.order, items: [skill] });
  }
  return [...buckets.entries()]
    .sort((a, b) => a[1].order - b[1].order || a[1].title.localeCompare(b[1].title))
    .map(([key, val]) => ({ key, title: val.title, items: val.items }));
}

export function formatSecretDelivery(raw?: string | null): string {
  const clean = (raw ?? "").trim().toLowerCase();
  if (clean === "plaintext") return "环境直传";
  if (clean === "http") return "HTTP 代理注入";
  if (clean === "env" || clean === "environment") return "环境变量";
  if (clean === "file" || clean === "mount") return "文件挂载";
  if (clean === "header" || clean === "http_header") return "请求头注入";
  return "服务器注入";
}

export function formatSecretKind(raw?: string | null): string {
  const clean = (raw ?? "").trim().toLowerCase();
  if (clean === "secret" || clean === "encrypted") return "加密凭据";
  if (clean === "env" || clean === "environment") return "环境变量";
  if (clean === "plaintext" || clean === "plain" || clean === "config") return "普通配置";
  if (clean === "token" || clean === "oauth") return "访问令牌";
  if (clean === "api_key" || clean === "apikey") return "API 密钥";
  return "配置项";
}

export function formatConnectorTransport(raw?: string | null): string {
  const clean = (raw ?? "").trim().toLowerCase();
  if (clean === "stdio" || clean === "local" || clean === "command") return "本机运行";
  if (
    clean === "sse" ||
    clean === "http" ||
    clean === "streamable-http" ||
    clean === "streamable_http" ||
    clean === "remote"
  ) {
    return "远程服务";
  }
  if (clean === "mcp") return "标准连接";
  return "扩展服务";
}
