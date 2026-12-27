import remoteMcpDirectoryJson from "../../../../packages/shared/src/data/remote-mcp-directory.json";
import {
  type DirectoryCategory,
  FLAGSHIP_APP_ORDER,
  INLINE_DIRECTORY_CATEGORIES,
} from "../../../../packages/shared/src/records/connector-directory";
import composioToolkitsJson from "../data/composio-toolkits.json";
import { type AppLocale, getLocale, type I18nKey, t } from "../i18n";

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

export interface DirectoryAppEntry {
  id: string;
  key: string;
  name: string;
  description: string;
  url: string;
  categories: DirectoryCategory[];
  auth: string;
  logoUrl: string | null;
  source: "native" | "remote" | "composio";
  rank: number;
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

const CATEGORY_LABEL_KEYS: Record<Exclude<DirectoryFilterCategory, "ai">, I18nKey> = {
  all: "mcpDir.cat.all",
  credentials: "mcpDir.cat.credentials",
  productivity: "mcpDir.cat.productivity",
  communication: "mcpDir.cat.communication",
  design: "mcpDir.cat.design",
  code: "mcpDir.cat.code",
  data: "mcpDir.cat.data",
  sales: "mcpDir.cat.sales",
  marketing: "mcpDir.cat.marketing",
  finance: "mcpDir.cat.finance",
  research: "mcpDir.cat.research",
  support: "mcpDir.cat.support",
  other: "mcpDir.cat.other",
};

export const CATEGORY_LABELS: Record<DirectoryFilterCategory, string> = new Proxy(
  { ai: "AI" } as Record<DirectoryFilterCategory, string>,
  {
    get(target, prop, receiver) {
      if (prop === "ai") return "AI";
      if (typeof prop === "string" && prop in CATEGORY_LABEL_KEYS) {
        return t(CATEGORY_LABEL_KEYS[prop as Exclude<DirectoryFilterCategory, "ai">]);
      }
      return Reflect.get(target, prop, receiver);
    },
  },
);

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

const FLAGSHIP_DESCRIPTION_KEYS: Record<string, I18nKey> = {
  gmail: "mcpDir.app.gmail",
  googlecalendar: "mcpDir.app.googlecalendar",
  googledrive: "mcpDir.app.googledrive",
  slack: "mcpDir.app.slack",
  googledocs: "mcpDir.app.googledocs",
  googlesheets: "mcpDir.app.googlesheets",
  outlook: "mcpDir.app.outlook",
  figma: "mcpDir.app.figma",
  zoom: "mcpDir.app.zoom",
  dropbox: "mcpDir.app.dropbox",
  atlassian: "mcpDir.app.atlassian",
  jira: "mcpDir.app.jira",
  stripe: "mcpDir.app.stripe",
  vercel: "mcpDir.app.vercel",
  canva: "mcpDir.app.canva",
  airtable: "mcpDir.app.airtable",
  hubspot: "mcpDir.app.hubspot",
  asana: "mcpDir.app.asana",
  clickup: "mcpDir.app.clickup",
  miro: "mcpDir.app.miro",
  gitlab: "mcpDir.app.gitlab",
  posthog: "mcpDir.app.posthog",
  intercom: "mcpDir.app.intercom",
  zapier: "mcpDir.app.zapier",
  discord: "mcpDir.app.discord",
  telegram: "mcpDir.app.telegram",
};

export function describeApp(id: string, name: string, raw: string): string {
  const knownKey = FLAGSHIP_DESCRIPTION_KEYS[normalizeAppKey(id)] ?? FLAGSHIP_DESCRIPTION_KEYS[normalizeAppKey(name)];
  if (knownKey) return t(knownKey);
  const text = raw.trim();
  const lead = `${name} is `.toLowerCase();
  if (!text.toLowerCase().startsWith(lead)) return text;
  const rest = text.slice(lead.length).replace(/^(?:an?|the)\s+/i, "");
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

const FLAGSHIP_RANK = new Map(FLAGSHIP_APP_ORDER.map((k, i) => [k, i]));

const SOURCE_PRIORITY: Record<DirectoryAppEntry["source"], number> = {
  native: 0,
  remote: 1,
  composio: 2,
};

const NATIVE_ENTRIES: readonly {
  id: string;
  name: string;
  descriptionKey: I18nKey;
  url: string;
  categories: DirectoryCategory[];
  auth: string;
}[] = [
  {
    id: "github",
    name: "GitHub",
    descriptionKey: "mcpDir.native.github",
    url: "https://api.githubcopilot.com/mcp/",
    categories: ["code"],
    auth: "token",
  },
  {
    id: "cloudflare",
    name: "Cloudflare",
    descriptionKey: "mcpDir.native.cloudflare",
    url: "https://mcp.cloudflare.com/mcp",
    categories: ["code"],
    auth: "oauth",
  },
  {
    id: "linear",
    name: "Linear",
    descriptionKey: "mcpDir.native.linear",
    url: "https://mcp.linear.app/mcp",
    categories: ["productivity", "code"],
    auth: "oauth",
  },
  {
    id: "notion",
    name: "Notion",
    descriptionKey: "mcpDir.native.notion",
    url: "https://mcp.notion.com/mcp",
    categories: ["productivity"],
    auth: "oauth",
  },
  {
    id: "sentry",
    name: "Sentry",
    descriptionKey: "mcpDir.native.sentry",
    url: "https://mcp.sentry.dev/mcp",
    categories: ["code"],
    auth: "oauth",
  },
  {
    id: "supabase",
    name: "Supabase",
    descriptionKey: "mcpDir.native.supabase",
    url: "https://mcp.supabase.com/mcp",
    categories: ["code", "data"],
    auth: "oauth",
  },
  {
    id: "context7",
    name: "Context7",
    descriptionKey: "mcpDir.native.context7",
    url: "https://mcp.context7.com/mcp",
    categories: ["code", "research"],
    auth: "none",
  },
  {
    id: "huggingface",
    name: "Hugging Face",
    descriptionKey: "mcpDir.native.huggingface",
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

  for (const n of NATIVE_ENTRIES) {
    const key = normalizeAppKey(n.name);
    seen.add(key);
    seen.add(normalizeAppKey(n.id));
    items.push({
      id: n.id,
      key,
      name: n.name,
      get description() {
        return t(n.descriptionKey);
      },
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
      get description() {
        return describeApp(r.id, r.name, r.description);
      },
      url: r.url,
      categories: normalizeCategories(r.categories ?? []),
      auth: r.auth ?? "oauth",
      logoUrl: r.logoUrl ?? null,
      source: "remote",
      rank: rankOf(key, r.id),
    });
  }

  for (const tk of composioToolkits) {
    const key = normalizeAppKey(tk.name || tk.slug);
    const slugKey = normalizeAppKey(tk.slug);
    if (!key || seen.has(key) || seen.has(slugKey)) continue;
    seen.add(key);
    seen.add(slugKey);
    items.push({
      id: tk.slug,
      key,
      name: tk.name || tk.slug,
      get description() {
        return describeApp(tk.slug, tk.name, tk.description ?? "");
      },
      url: "",
      categories: normalizeCategories([tk.category, tk.name]),
      auth: Array.isArray(tk.auth) ? (tk.auth[0] ?? "oauth") : (tk.auth ?? "oauth"),
      logoUrl: tk.logo ?? `https://logos.composio.dev/api/${encodeURIComponent(tk.slug)}`,
      source: "composio",
      rank: rankOf(key, tk.slug),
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
const COMPOSIO_MERGED_CACHE = new WeakMap<readonly RawComposioToolkit[], DirectoryAppEntry[]>();

interface SearchIndexEntry {
  readonly nameLower: string;
  readonly idLower: string;
  descLocale: AppLocale | null;
  descLower: string;
}

const SEARCH_INDEX_CACHE = new WeakMap<DirectoryAppEntry, SearchIndexEntry>();

function searchIndexOf(item: DirectoryAppEntry, locale: AppLocale): SearchIndexEntry {
  let cached = SEARCH_INDEX_CACHE.get(item);
  if (!cached) {
    cached = {
      nameLower: item.name.toLowerCase(),
      idLower: item.id.toLowerCase(),
      descLocale: locale,
      descLower: item.description.toLowerCase(),
    };
    SEARCH_INDEX_CACHE.set(item, cached);
    return cached;
  }
  if (cached.descLocale !== locale) {
    cached.descLocale = locale;
    cached.descLower = item.description.toLowerCase();
  }
  return cached;
}

function mergedCatalogFor(composio?: readonly RawComposioToolkit[] | null): DirectoryAppEntry[] {
  if (!composio || composio.length === 0) return DEFAULT_MERGED;
  let cached = COMPOSIO_MERGED_CACHE.get(composio);
  if (!cached) {
    cached = mergeDirectoryCatalog(composio);
    COMPOSIO_MERGED_CACHE.set(composio, cached);
  }
  return cached;
}

export function aboutApp(slug: string, name: string): DirectoryAppEntry | undefined {
  const keys = [normalizeAppKey(slug), normalizeAppKey(name)];
  return DEFAULT_MERGED.find((entry) => keys.includes(entry.key) || keys.includes(normalizeAppKey(entry.id)));
}

export function buildMcpDirectory(
  connected: readonly { catalogId?: string; slug?: string; title?: string }[],
  options?: {
    query?: string;
    category?: DirectoryFilterCategory;
    composio?: readonly RawComposioToolkit[] | null;
  },
): DirectoryAppEntry[] {
  const base = mergedCatalogFor(options?.composio);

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
  const locale = q ? getLocale() : null;

  return base.filter((item) => {
    if (usedIds.has(item.id.toLowerCase()) || usedKeys.has(item.key)) return false;
    if (cat !== "all" && !item.categories.includes(cat)) return false;
    if (!q) return true;
    const idx = searchIndexOf(item, locale!);
    return idx.nameLower.includes(q) || idx.idLower.includes(q) || idx.descLower.includes(q);
  });
}
