import remoteMcpDirectoryJson from "../../../../packages/shared/src/data/remote-mcp-directory.json";
import {
  type DirectoryCategory,
  FLAGSHIP_APP_ORDER,
  INLINE_DIRECTORY_CATEGORIES,
} from "../../../../packages/shared/src/records/connector-directory";
import composioToolkitsJson from "../data/composio-toolkits.json";

export type { DirectoryCategory };

export type DirectoryFilterCategory = "all" | DirectoryCategory;

export interface RawComposioToolkit {
  slug: string;
  name: string;
  description?: string;
  category?: string;
  logo?: string | null;
  auth?: string | readonly string[];
  tools?: number;
}

export interface LocalMcpPreset {
  command: string;
  args: readonly string[];
  hint: string;
  docsUrl: string;
}

export interface DirectoryAppEntry {
  id: string;
  key: string;
  name: string;
  description: string;
  url: string;
  categories: DirectoryCategory[];
  auth: string;
  logoUrl: string | null;
  source: "local" | "native" | "remote" | "composio";
  rank: number;
  localPreset?: LocalMcpPreset;
}

export const INLINE_CATEGORIES: readonly DirectoryFilterCategory[] = [
  "all",
  ...INLINE_DIRECTORY_CATEGORIES,
];

export const MORE_CATEGORIES: readonly DirectoryCategory[] = [
  "data",
  "sales",
  "marketing",
  "finance",
  "research",
  "support",
  "ai",
  "other",
];

export const CATEGORY_LABELS: Record<DirectoryFilterCategory, string> = {
  all: "全部",
  credentials: "安全与密码",
  productivity: "效率",
  communication: "沟通",
  design: "设计",
  code: "开发",
  data: "数据",
  sales: "销售",
  marketing: "营销",
  finance: "财务",
  research: "研究",
  support: "客服",
  ai: "AI",
  other: "其他",
};

const CATEGORY_ALIASES: Record<string, DirectoryCategory> = {
  credentials: "credentials",
  security: "credentials",
  auth: "credentials",
  productivity: "productivity",
  "project management": "productivity",
  "task management": "productivity",
  "notes & docs": "productivity",
  documents: "productivity",
  calendar: "productivity",
  communication: "communication",
  messaging: "communication",
  email: "communication",
  chat: "communication",
  social: "communication",
  design: "design",
  creative: "design",
  media: "design",
  code: "code",
  "developer tools": "code",
  development: "code",
  devtools: "code",
  devops: "code",
  infrastructure: "code",
  cloud: "code",
  data: "data",
  analytics: "data",
  database: "data",
  databases: "data",
  bi: "data",
  sales: "sales",
  crm: "sales",
  marketing: "marketing",
  seo: "marketing",
  advertising: "marketing",
  finance: "finance",
  accounting: "finance",
  payments: "finance",
  billing: "finance",
  ecommerce: "finance",
  research: "research",
  search: "research",
  knowledge: "research",
  support: "support",
  "customer support": "support",
  helpdesk: "support",
  ticketing: "support",
  ai: "ai",
  llm: "ai",
  "machine learning": "ai",
  automation: "productivity",
  storage: "productivity",
  "file management": "productivity",
};

function normalizeCategories(raw: readonly (string | undefined)[]): DirectoryCategory[] {
  const out = new Set<DirectoryCategory>();
  for (const item of raw) {
    if (!item) continue;
    const clean = item.trim().toLowerCase();
    if (!clean) continue;
    const direct = CATEGORY_ALIASES[clean];
    if (direct) {
      out.add(direct);
      continue;
    }
    for (const [alias, cat] of Object.entries(CATEGORY_ALIASES)) {
      if (clean.includes(alias)) {
        out.add(cat);
        break;
      }
    }
  }
  return out.size > 0 ? [...out] : ["other"];
}

const FLAGSHIP_DESCRIPTIONS: Record<string, string> = {
  gmail: "收发和搜索邮件",
  googlecalendar: "日程与提醒",
  googledrive: "文件存储与共享",
  slack: "团队频道与消息",
  googledocs: "在线文档",
  googlesheets: "在线表格",
  outlook: "邮件、日历与联系人",
  figma: "界面设计稿",
  zoom: "视频会议",
  dropbox: "文件同步与共享",
  atlassian: "Jira 事项与 Confluence 页面",
  jira: "缺陷、事项与敏捷项目",
  stripe: "收款与订阅",
  vercel: "网站部署与托管",
  canva: "海报、演示与社交图片",
  airtable: "表格式数据库",
  hubspot: "客户、销售与营销",
  asana: "任务与项目",
  clickup: "任务、文档与目标",
  miro: "在线白板",
  gitlab: "代码仓库与流水线",
  posthog: "产品数据分析",
  intercom: "在线客服与消息",
  zapier: "连接应用的自动化流程",
  discord: "社区聊天与语音",
  telegram: "聊天与机器人",
};

export function describeApp(id: string, name: string, raw: string): string {
  const known = FLAGSHIP_DESCRIPTIONS[normalizeAppKey(id)] ?? FLAGSHIP_DESCRIPTIONS[normalizeAppKey(name)];
  if (known) return known;
  const text = raw.trim();
  const lead = `${name} is `.toLowerCase();
  if (!text.toLowerCase().startsWith(lead)) return text;
  const rest = text.slice(lead.length).replace(/^(?:an?|the)\s+/i, "");
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

const FLAGSHIP_RANK = new Map(FLAGSHIP_APP_ORDER.map((k, i) => [k, i]));

const SOURCE_PRIORITY: Record<DirectoryAppEntry["source"], number> = {
  local: 0,
  native: 1,
  remote: 2,
  composio: 3,
};

export const LOCAL_PRESET_ENTRIES: readonly {
  id: string;
  name: string;
  description: string;
  categories: DirectoryCategory[];
  localPreset: LocalMcpPreset;
}[] = [
  {
    id: "mobile-mcp",
    name: "Mobile MCP",
    description: "iOS / Android 模拟器与真机自动化",
    categories: ["code"],
    localPreset: {
      command: "npx",
      args: ["-y", "@mobilenext/mobile-mcp@latest"],
      hint: "需本机已装 Node.js，支持 iOS 模拟器与 Android 设备控制",
      docsUrl: "https://github.com/mobile-next/mobile-mcp",
    },
  },
  {
    id: "iphone-use",
    name: "iPhone Use",
    description: "USB 直连操控真机 iPhone 应用",
    categories: ["code"],
    localPreset: {
      command: "uvx",
      args: ["iphone-use"],
      hint: "需 USB 连接 iPhone 并开启开发者模式",
      docsUrl: "https://github.com/YueChen-C/iphone-use",
    },
  },
];

const NATIVE_ENTRIES: readonly {
  id: string;
  name: string;
  description: string;
  url: string;
  categories: DirectoryCategory[];
  auth: string;
}[] = [
  {
    id: "github",
    name: "GitHub",
    description: "仓库、议题、拉取请求与工作流",
    url: "https://api.githubcopilot.com/mcp/",
    categories: ["code"],
    auth: "token",
  },
  {
    id: "cloudflare",
    name: "Cloudflare",
    description: "边缘函数、域名解析与对象存储",
    url: "https://mcp.cloudflare.com/mcp",
    categories: ["code"],
    auth: "oauth",
  },
  {
    id: "linear",
    name: "Linear",
    description: "议题、项目与迭代周期",
    url: "https://mcp.linear.app/mcp",
    categories: ["productivity", "code"],
    auth: "oauth",
  },
  {
    id: "notion",
    name: "Notion",
    description: "页面与数据库",
    url: "https://mcp.notion.com/mcp",
    categories: ["productivity"],
    auth: "oauth",
  },
  {
    id: "sentry",
    name: "Sentry",
    description: "错误与性能问题",
    url: "https://mcp.sentry.dev/mcp",
    categories: ["code"],
    auth: "oauth",
  },
  {
    id: "supabase",
    name: "Supabase",
    description: "数据库、函数与项目管理",
    url: "https://mcp.supabase.com/mcp",
    categories: ["code", "data"],
    auth: "oauth",
  },
  {
    id: "context7",
    name: "Context7",
    description: "最新的库文档与代码示例",
    url: "https://mcp.context7.com/mcp",
    categories: ["code", "research"],
    auth: "none",
  },
  {
    id: "huggingface",
    name: "Hugging Face",
    description: "模型、数据集与推理服务",
    url: "https://huggingface.co/mcp",
    categories: ["ai", "code"],
    auth: "oauth",
  },
];

export function normalizeAppKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
}

function rankOf(key: string, slug?: string): number {
  const byKey = FLAGSHIP_RANK.get(key);
  if (byKey !== undefined) return byKey;
  if (slug) {
    const bySlug = FLAGSHIP_RANK.get(normalizeAppKey(slug));
    if (bySlug !== undefined) return bySlug;
  }
  return Number.MAX_SAFE_INTEGER;
}

interface RawRemoteApp {
  id: string;
  name: string;
  description: string;
  url: string;
  categories?: string[];
  auth?: string;
  logoUrl?: string | null;
}

function unwrapComposioToolkits(raw: unknown): readonly RawComposioToolkit[] {
  if (Array.isArray(raw)) return raw as readonly RawComposioToolkit[];
  if (raw && typeof raw === "object" && Array.isArray((raw as { toolkits?: unknown }).toolkits)) {
    return (raw as { toolkits: readonly RawComposioToolkit[] }).toolkits;
  }
  return [];
}

const DEFAULT_COMPOSIO_TOOLKITS = unwrapComposioToolkits(composioToolkitsJson);

export function mergeDirectoryCatalog(
  composioToolkits: readonly RawComposioToolkit[] = DEFAULT_COMPOSIO_TOOLKITS,
): DirectoryAppEntry[] {
  const seen = new Set<string>();
  const items: DirectoryAppEntry[] = [];

  for (const l of LOCAL_PRESET_ENTRIES) {
    const key = normalizeAppKey(l.name);
    seen.add(key);
    seen.add(normalizeAppKey(l.id));
    items.push({
      id: l.id,
      key,
      name: l.name,
      description: l.description,
      url: "",
      categories: l.categories,
      auth: "none",
      logoUrl: null,
      source: "local",
      rank: Number.MAX_SAFE_INTEGER - 1,
      localPreset: l.localPreset,
    });
  }

  for (const n of NATIVE_ENTRIES) {
    const key = normalizeAppKey(n.name);
    seen.add(key);
    seen.add(normalizeAppKey(n.id));
    items.push({
      id: n.id,
      key,
      name: n.name,
      description: n.description,
      url: n.url,
      categories: n.categories,
      auth: n.auth,
      logoUrl: null,
      source: "native",
      rank: rankOf(key, n.id),
    });
  }

  for (const r of remoteMcpDirectoryJson as readonly RawRemoteApp[]) {
    const key = normalizeAppKey(r.name || r.id);
    const idKey = normalizeAppKey(r.id);
    if (!key || seen.has(key) || seen.has(idKey)) continue;
    seen.add(key);
    seen.add(idKey);
    items.push({
      id: r.id,
      key,
      name: r.name,
      description: describeApp(r.id, r.name, r.description),
      url: r.url,
      categories: normalizeCategories(r.categories ?? []),
      auth: r.auth ?? "oauth",
      logoUrl: r.logoUrl ?? null,
      source: "remote",
      rank: rankOf(key, r.id),
    });
  }

  for (const t of composioToolkits) {
    const key = normalizeAppKey(t.name || t.slug);
    const slugKey = normalizeAppKey(t.slug);
    if (!key || seen.has(key) || seen.has(slugKey)) continue;
    seen.add(key);
    seen.add(slugKey);
    items.push({
      id: t.slug,
      key,
      name: t.name || t.slug,
      description: describeApp(t.slug, t.name, t.description ?? ""),
      url: "",
      categories: normalizeCategories([t.category, t.name]),
      auth: Array.isArray(t.auth) ? (t.auth[0] ?? "oauth") : (t.auth ?? "oauth"),
      logoUrl: t.logo ?? `https://logos.composio.dev/api/${encodeURIComponent(t.slug)}`,
      source: "composio",
      rank: rankOf(key, t.slug),
    });
  }

  items.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.source !== b.source) return SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source];
    return a.name.localeCompare(b.name);
  });

  return items;
}

const DEFAULT_MERGED = mergeDirectoryCatalog(DEFAULT_COMPOSIO_TOOLKITS);

export function buildMcpDirectory(
  connected: readonly { catalogId?: string; slug?: string; title?: string }[],
  options?: {
    query?: string;
    category?: DirectoryFilterCategory;
    composio?: readonly RawComposioToolkit[] | null;
  },
): DirectoryAppEntry[] {
  const base =
    options?.composio && options.composio.length > 0
      ? mergeDirectoryCatalog(options.composio)
      : DEFAULT_MERGED;

  const usedKeys = new Set<string>();
  const usedIds = new Set<string>();
  for (const c of connected) {
    if (c.catalogId) {
      usedIds.add(c.catalogId.toLowerCase());
      usedKeys.add(normalizeAppKey(c.catalogId));
    }
    if (c.slug) usedKeys.add(normalizeAppKey(c.slug));
    if (c.title) usedKeys.add(normalizeAppKey(c.title));
  }

  const q = (options?.query ?? "").trim().toLowerCase();
  const cat = options?.category ?? "all";

  return base
    .filter((item) => !usedIds.has(item.id.toLowerCase()) && !usedKeys.has(item.key))
    .filter((item) => cat === "all" || item.categories.includes(cat))
    .filter(
      (item) =>
        !q ||
        item.name.toLowerCase().includes(q) ||
        item.id.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q),
    );
}
