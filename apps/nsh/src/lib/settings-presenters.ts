import type { CairnSkill } from "../api/types";
import { t } from "../i18n";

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
  wechat: { slug: "wechat", get name() { return t("settingsPres.platform.wechat"); } },
  weixin: { slug: "wechat", get name() { return t("settingsPres.platform.wechat"); } },
  feishu: { slug: "feishu", get name() { return t("settingsPres.platform.feishu"); } },
  lark: { slug: "feishu", get name() { return t("settingsPres.platform.feishu"); } },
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
    return { label: t("settingsPres.status.connected"), tone: "running" };
  }
  if (s === "pending" || s === "authorizing" || s === "waiting" || s === "qr") {
    return { label: t("settingsPres.status.pending"), tone: "waiting" };
  }
  if (s === "error" || s === "failed" || s === "expired") {
    return { label: t("settingsPres.status.reconnect"), tone: "waiting" };
  }
  return { label: status || t("settingsPres.status.disconnected"), tone: "neutral" };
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
        statusLabel: t("settingsPres.status.disconnected"),
        statusTone: "neutral",
        accountLabel: t("settingsPres.status.disconnected"),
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
        ? t("settingsPres.accountSummary", { primary: primary.label, count: matched.length })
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

export function skillGroupOf(skill: CairnSkill): { key: string; title: string; order: number } {
  if (skill.computerName) return { key: `on:${skill.computerName}`, title: t("settingsPres.skillsOn", { computer: skill.computerName }), order: 3 };
  if (skill.source?.kind === "github") return { key: "github", title: t("settingsPres.skillsGithub"), order: 1 };
  if (skill.origin === "local" || skill.source) return { key: "local", title: t("settingsPres.skillsLocal"), order: 2 };
  return { key: "cairn", title: t("settingsPres.skillsCairn"), order: 0 };
}

export function groupSkillsBySource(skills: readonly CairnSkill[]): SkillGroup[] {
  const buckets = new Map<string, { title: string; order: number; items: CairnSkill[] }>();
  for (const skill of skills) {
    const meta = skillGroupOf(skill);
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
  if (clean === "plaintext") return t("settingsPres.delivery.plaintext");
  if (clean === "http") return t("settingsPres.delivery.http");
  if (clean === "env" || clean === "environment") return t("settingsPres.delivery.env");
  if (clean === "file" || clean === "mount") return t("settingsPres.delivery.file");
  if (clean === "header" || clean === "http_header") return t("settingsPres.delivery.header");
  return t("settingsPres.delivery.default");
}

export function formatSecretKind(raw?: string | null): string {
  const clean = (raw ?? "").trim().toLowerCase();
  if (clean === "secret" || clean === "encrypted") return t("settingsPres.kind.secret");
  if (clean === "env" || clean === "environment") return t("settingsPres.kind.env");
  if (clean === "plaintext" || clean === "plain" || clean === "config") return t("settingsPres.kind.plaintext");
  if (clean === "token" || clean === "oauth") return t("settingsPres.kind.token");
  if (clean === "api_key" || clean === "apikey") return t("settingsPres.kind.apiKey");
  return t("settingsPres.kind.default");
}

export function formatConnectorTransport(raw?: string | null): string {
  const clean = (raw ?? "").trim().toLowerCase();
  if (clean === "stdio" || clean === "local" || clean === "command") return t("settingsPres.transport.local");
  if (
    clean === "sse" ||
    clean === "http" ||
    clean === "streamable-http" ||
    clean === "streamable_http" ||
    clean === "remote"
  ) {
    return t("settingsPres.transport.remote");
  }
  if (clean === "mcp") return t("settingsPres.transport.mcp");
  return t("settingsPres.transport.default");
}
