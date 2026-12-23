import type { CairnMachine } from "../api/types";
import { cleanup, colorScheme, context, Image, type ImageAsset, type ImageStyle, signal, Text, token, View } from "nsh";
import doubaoMark from "../../assets/doubao.png";
import { type BrandRef, engineBrand, modelBrand, sourceBrand } from "../lib/brand-identity";
import { deviceKind, type DeviceKind, type SystemIconName, systemIcons, type SystemSymbolName, systemSymbols } from "../lib/system-icons";
import { BRAND_MARK_URIS } from "./brand-marks";
import { BRAND_REGISTRY } from "./brand-registry";
import { HARNESS_BRAND_URIS } from "./harness-icons";
import { GLYPHS } from "./glyph-registry";

export type BrandToneKey =
  | "fg"
  | "muted"
  | "primary-fg"
  | "accent"
  | "accent-fg"
  | "field"
  | "viewer"
  | "running"
  | "waiting"
  | "error"
  | "brand-claude"
  | "brand-openai"
  | "brand-ollama"
  | "brand-mcp"
  | "brand-github"
  | "brand-linear"
  | "brand-notion"
  | "brand-slack"
  | "brand-sentry"
  | "brand-vercel"
  | "brand-supabase"
  | "brand-cloudflare"
  | "brand-stripe"
  | "brand-posthog"
  | "brand-datadog"
  | "brand-figma"
  | "brand-huggingface"
  | "brand-google"
  | "brand-playwright"
  | "brand-postgres"
  | "brand-context7"
  | "brand-jira";

function svgUri(svg: string): string {
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export function resolveToneColor(tone: BrandToneKey): string {
  switch (tone) {
    case "fg": return token("foreground");
    case "muted": return token("muted-foreground");
    case "primary-fg": return token("primary-foreground");
    case "accent": return token("accent");
    case "accent-fg": return token("accent-foreground");
    case "field": return token("field");
    case "viewer": return "#ffffff";
    case "running": return token("status-running");
    case "waiting": return token("status-waiting");
    case "error": return token("status-error");
    default: return token(tone);
  }
}

export function normalizeBrandSlug(raw: string): string {
  const k = raw.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (BRAND_REGISTRY[k]) return k;
  if (k.includes("wechat") || k.includes("weixin")) return "wechat";
  if (k.includes("slack")) return "slack";
  if (k.includes("claude")) return "claude";
  if (k.includes("anthropic")) return "anthropic";
  if (k.includes("openai") || k.includes("gpt") || k.includes("codex")) return "openai";
  if (k.includes("gemini")) return "gemini";
  if (k.includes("googlecalendar")) return "googlecalendar";
  if (k.includes("googledrive")) return "googledrive";
  if (k.includes("googledocs")) return "googledocs";
  if (k.includes("googlesheets")) return "googlesheets";
  if (k.includes("gmail")) return "gmail";
  if (k.includes("google")) return "google";
  if (k.includes("postgres")) return "postgres";
  if (k.includes("huggingface")) return "huggingface";
  if (k.includes("cloudflare")) return "cloudflare";
  if (k.includes("github")) return "github";
  if (k.includes("gitlab")) return "gitlab";
  if (k.includes("linear")) return "linear";
  if (k.includes("notion")) return "notion";
  if (k.includes("sentry")) return "sentry";
  if (k.includes("vercel")) return "vercel";
  if (k.includes("supabase")) return "supabase";
  if (k.includes("stripe")) return "stripe";
  if (k.includes("figma")) return "figma";
  if (k.includes("discord")) return "discord";
  if (k.includes("telegram")) return "telegram";
  if (k.includes("atlassian")) return "atlassian";
  if (k.includes("jira")) return "jira";
  if (k.includes("context7")) return "context7";
  if (k.includes("posthog")) return "posthog";
  if (k.includes("datadog")) return "datadog";
  if (k.includes("airtable")) return "airtable";
  if (k.includes("hubspot")) return "hubspot";
  if (k.includes("asana")) return "asana";
  if (k.includes("clickup")) return "clickup";
  if (k.includes("miro")) return "miro";
  if (k.includes("intercom")) return "intercom";
  if (k.includes("zapier")) return "zapier";
  if (k.includes("dropbox")) return "dropbox";
  if (k.includes("zoom")) return "zoom";
  if (k.includes("tailscale")) return "tailscale";
  if (k.includes("ollama")) return "ollama";
  if (k.includes("mistral")) return "mistral";
  if (k.includes("mcp")) return "mcp";
  return k;
}

export type IconSize = 12 | 15 | 16 | 18 | 20 | 24;

const ICON_SIZES: readonly IconSize[] = [24, 20, 18, 16, 12];

export function iconSizeWithin(px: number): IconSize {
  return ICON_SIZES.find((size) => size <= px) ?? 12;
}

export interface MarkGate {
  begin: () => () => void;
}

export const MarksShown = context<MarkGate | null>(null);

export function Mark(props: { src: string | ImageAsset; style: ImageStyle }) {
  const gate = MarksShown();
  if (!gate) return <Image src={props.src} style={props.style} />;
  let done: (() => void) | undefined;
  const end = () => done?.();
  cleanup(end);
  return (
    <Image
      src={props.src}
      style={props.style}
      onLoadStart={() => {
        end();
        done = gate.begin();
      }}
      onLoadEnd={end}
    />
  );
}

export function Icon(props: { name: string; size?: IconSize; tone?: BrandToneKey; color?: string }) {
  const uri = () => {
    const body = GLYPHS[props.name] ?? GLYPHS.folder!;
    const ink = props.color ?? resolveToneColor(props.tone ?? "muted");
    return svgUri(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none">${body.replaceAll("currentColor", ink)}</svg>`,
    );
  };
  const s = () => props.size ?? 16;
  return <Mark src={uri()} style={{ width: s(), height: s() }} />;
}

const GAUGE_TICKS = 23;
const GAUGE_FROM_DEG = 194;
const GAUGE_SWEEP_DEG = 208;

export function DiskGauge(props: { percent: number; tone: BrandToneKey }) {
  const uri = () => {
    const lit = (props.percent / 100) * GAUGE_TICKS;
    const on = resolveToneColor(props.tone);
    const off = resolveToneColor("muted");
    const ticks = Array.from({ length: GAUGE_TICKS }, (_, i) => {
      const at = ((GAUGE_FROM_DEG - (i * GAUGE_SWEEP_DEG) / (GAUGE_TICKS - 1)) * Math.PI) / 180;
      const point = (r: number) => `${(24 + r * Math.cos(at)).toFixed(2)} ${(24 - r * Math.sin(at)).toFixed(2)}`;
      return `<path d="M${point(19.6)}L${point(22.2)}" stroke="${i < lit ? on : off}" stroke-opacity="${i + 1 <= lit ? 1 : i < lit ? Math.max(0.25, lit - i).toFixed(2) : 0.25}" stroke-width="2" stroke-linecap="round"/>`;
    });
    return svgUri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 32" fill="none">${ticks.join("")}</svg>`);
  };
  return <Mark src={uri()} style={{ width: 48, height: 32 }} />;
}

export function CheckSeal(props: { size: number; color: string }) {
  const uri = () =>
    svgUri(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 18" fill="none"><mask id="m"><rect width="18" height="18" fill="white"/><path d="M5.5 9.25 7.75 11.5 12.5 6.5" stroke="black" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></mask><circle cx="9" cy="9" r="9" fill="${props.color}" mask="url(#m)"/></svg>`,
    );
  return <Mark src={uri()} style={{ width: props.size, height: props.size }} />;
}

export function SendArrow(props: { tone: BrandToneKey }) {
  const uri = () =>
    svgUri(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none"><path d="M3.4 5.7 8 1l4.6 4.7M8 1v14" stroke="${resolveToneColor(props.tone)}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    );
  return <Mark src={uri()} style={{ width: 16, height: 16 }} />;
}

const DOC_BADGE_COLORS: Record<string, string> = {
  pdf: "#DC2626",
  html: "#EA580C",
  htm: "#EA580C",
  csv: "#16A34A",
  tsv: "#16A34A",
  xls: "#16A34A",
  xlsx: "#16A34A",
  doc: "#1D4ED8",
  docx: "#1D4ED8",
  rtf: "#1D4ED8",
  ppt: "#D97706",
  pptx: "#D97706",
  key: "#D97706",
  ts: "#2563EB",
  tsx: "#2563EB",
  js: "#CA8A04",
  jsx: "#CA8A04",
  py: "#2563EB",
  rs: "#C2410C",
  go: "#0284C7",
  css: "#2563EB",
  sh: "#334155",
  sql: "#0F766E",
  json: "#4F46E5",
  yaml: "#4F46E5",
  yml: "#4F46E5",
  toml: "#4F46E5",
  xml: "#4F46E5",
  md: "#475569",
  mdx: "#475569",
  txt: "#64748B",
  log: "#64748B",
  zip: "#78716C",
  tar: "#78716C",
  gz: "#78716C",
  tgz: "#78716C",
  rar: "#78716C",
  "7z": "#78716C",
  mp4: "#7C3AED",
  mov: "#7C3AED",
  m4v: "#7C3AED",
  webm: "#7C3AED",
  mp3: "#DB2777",
  wav: "#DB2777",
  m4a: "#DB2777",
  flac: "#DB2777",
};

export function DocumentShape(props: { height: number; ext?: string }) {
  const cleanExt = () => (props.ext ?? "").replace(/^\./, "").trim().toLowerCase();
  const badgeText = () => {
    const raw = cleanExt().toUpperCase();
    if (!raw) return "";
    return raw.length > 4 ? raw.slice(0, 4) : raw;
  };
  const badgeColor = () => DOC_BADGE_COLORS[cleanExt()] ?? "#52525B";
  const width = () => (props.height * 34) / 44;
  const uri = () => {
    const dark = colorScheme() === "dark";
    const body = dark ? "#5C5F69" : "#9CA3AF";
    const flap = dark ? "#868A96" : "#CBD5E1";
    const line = dark ? "rgba(255,255,255,0.22)" : "rgba(255,255,255,0.55)";
    const label = badgeText();
    const lines = !label
      ? `<rect x="6" y="16" width="16" height="2" rx="1" fill="${line}"/><rect x="6" y="22" width="22" height="2" rx="1" fill="${line}"/><rect x="6" y="28" width="18" height="2" rx="1" fill="${line}"/>`
      : `<rect x="6" y="10" width="11" height="2" rx="1" fill="${line}"/><rect x="6" y="15" width="18" height="2" rx="1" fill="${line}"/>`;
    return svgUri(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 34 44">` +
        `<path d="M5 0H22L34 12V39A5 5 0 0 1 29 44H5A5 5 0 0 1 0 39V5A5 5 0 0 1 5 0Z" fill="${body}"/>` +
        `<path d="M22 0L34 12H26A4 4 0 0 1 22 8Z" fill="${flap}"/>` +
        `${lines}</svg>`,
    );
  };
  const fontSize = () => {
    const len = badgeText().length;
    const scale = props.height / 44;
    const base = len <= 2 ? 10 : len === 3 ? 8.8 : 7.1;
    return Math.max(6, Math.round(base * scale * 10) / 10);
  };
  return (
    <View style={{ width: width(), height: props.height, position: "relative", flexShrink: 0 }}>
      <Mark src={uri()} style={{ width: width(), height: props.height }} />
      <If when={badgeText().length > 0}>
        <View
          style={{
            position: "absolute",
            left: Math.round(width() * 0.06),
            right: Math.round(width() * 0.06),
            bottom: Math.round(props.height * 0.14),
            height: Math.max(10, Math.round(props.height * 0.34)),
            borderRadius: Math.max(2.5, Math.round(props.height * 0.08)),
            backgroundColor: badgeColor(),
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text
            style={{
              color: "#FFFFFF",
              fontSize: fontSize(),
              fontWeight: "700",
              letterSpacing: badgeText().length >= 4 ? -0.3 : 0.2,
              lineHeight: fontSize(),
              numberOfLines: 1,
            }}
          >
            {badgeText()}
          </Text>
        </View>
      </If>
    </View>
  );
}

export function CairnMark(props: { size?: number; tone?: BrandToneKey }) {
  const uri = () => {
    const stroke = resolveToneColor(props.tone ?? "fg");
    return svgUri(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" fill="none" stroke="${stroke}" stroke-linecap="round" stroke-linejoin="round" stroke-width="8.6"><path d="M13 52C16 23 38 9 48 23C58 37 28 53 33 71C38 89 66 93 84 60 M16 77C26 62 52 25 74 23C96 21 82 50 57 61"/></svg>`,
    );
  };
  const s = () => props.size ?? 18;
  return <Mark src={uri()} style={{ width: s(), height: s() }} />;
}

export function BrandMark(props: { vendor: string; size?: number; tone?: BrandToneKey; colored?: boolean }) {
  const uri = () => {
    const key = normalizeBrandSlug(props.vendor);
    const entry = BRAND_REGISTRY[key];
    if (entry) return colorScheme() === "dark" ? entry.dark : entry.light;
    const mark = BRAND_MARK_URIS[key];
    if (mark) return colorScheme() === "dark" ? mark.dark : mark.light;
    const fallback = BRAND_REGISTRY.mcp;
    return colorScheme() === "dark" ? fallback.dark : fallback.light;
  };
  const s = () => props.size ?? 16;
  return <Mark src={uri()} style={{ width: s(), height: s() }} />;
}

const failedLogoUrls = new Set<string>();

function monogramOf(name: string): string {
  const parts = name
    .trim()
    .split(/[\s_-]+/)
    .filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`.toUpperCase();
  }
  return name.trim().slice(0, 2).toUpperCase() || "?";
}

export function AppBrandTile(props: {
  slug: string;
  name?: string;
  logoUrl?: string | null;
  size?: number;
}) {
  const imgFailed = signal(false);
  const box = () => props.size ?? 30;
  const inner = () => Math.round(box() * 0.58);
  const registryKey = () => normalizeBrandSlug(props.slug);
  const registryEntry = () => BRAND_REGISTRY[registryKey()] ?? null;
  const canUseRemoteLogo = () =>
    !registryEntry() &&
    Boolean(props.logoUrl) &&
    !imgFailed() &&
    !failedLogoUrls.has(props.logoUrl!);

  return (
    <View
      class="rounded-[8px] border-[0.5px] border-hairline bg-background items-center justify-center shrink-0 overflow-hidden"
      style={{ width: box(), height: box(), borderCurve: "continuous" }}
    >
      <If when={registryEntry()}>
        {(entry) => (
          <Mark
            src={colorScheme() === "dark" ? entry().dark : entry().light}
            style={{ width: inner(), height: inner(), objectFit: "contain" }}
          />
        )}
      </If>
      <If when={canUseRemoteLogo()}>
        <Image
          src={props.logoUrl!}
          onError={() => {
            if (props.logoUrl) failedLogoUrls.add(props.logoUrl);
            imgFailed.set(true);
          }}
          style={{ width: inner(), height: inner(), objectFit: "contain" }}
        />
      </If>
      <If when={!registryEntry() && !canUseRemoteLogo()}>
        <Text class="text-[11px] font-semibold text-muted-foreground">
          {monogramOf(props.name ?? props.slug)}
        </Text>
      </If>
    </View>
  );
}

export function machineIconName(machine?: CairnMachine | null): string {
  const k = [
    machine?.capabilities?.osPlatform,
    machine?.capabilities?.computerName,
    machine?.kind,
    machine?.hostname,
  ]
    .join(" ")
    .toLowerCase();
  if (k.includes("macbook") || k.includes("laptop")) return "laptop";
  if (k.includes("linux") || k.includes("server") || k.includes("cloud") || k.includes("vps")) return "server";
  return "monitor";
}

const DEVICE_GLYPH: Partial<Record<DeviceKind, string>> = {
  "macbook-air": "laptop",
  "macbook-pro": "laptop",
  iphone: "smartphone",
  ipad: "smartphone",
  android: "smartphone",
  linux: "server",
};

export function SystemIcon(props: { name: SystemIconName; size: number; fallback: string }) {
  const src = () => systemIcons()[props.name];
  return (
    <>
      <If when={src()}>{(uri) => <Mark src={uri()} style={{ width: props.size, height: props.size }} />}</If>
      <If when={!src()}>
        <View class="items-center justify-center" style={{ width: props.size, height: props.size }}>
          <Icon name={props.fallback} size={iconSizeWithin(props.size * 0.8)} tone="muted" />
        </View>
      </If>
    </>
  );
}

export function SfSymbol(props: {
  name: SystemSymbolName;
  size: number;
  inverted?: boolean;
  fallback: string;
  color?: string;
}) {
  const uri = () => {
    const pair = systemSymbols()[props.name];
    if (!pair) return null;
    const isDark = colorScheme() === "dark";
    const useLightInk = props.inverted ? !isDark : isDark;
    return useLightInk ? pair.dark : pair.light;
  };
  return (
    <>
      <If when={uri()}>{(src) => <Mark src={src()} style={{ width: props.size, height: props.size }} />}</If>
      <If when={!uri()}>
        <Icon name={props.fallback} size={iconSizeWithin(props.size)} color={props.color} tone="fg" />
      </If>
    </>
  );
}

const SYSTEM_DEVICE_KINDS: ReadonlySet<DeviceKind> = new Set([
  "mac-mini",
  "mac-studio",
  "mac-pro",
  "macbook-air",
  "macbook-pro",
  "imac",
  "mac",
  "iphone",
  "ipad",
]);

export function DeviceMark(props: {
  name: string;
  osPlatform?: string | null;
  osDistribution?: string | null;
  size: number;
  dimmed?: boolean;
}) {
  const kind = () => deviceKind(props.name, props.osPlatform, props.osDistribution);
  const drawnBySystem = (): SystemIconName | null => {
    const found = kind();
    return found && SYSTEM_DEVICE_KINDS.has(found) ? (found as SystemIconName) : null;
  };
  const brand = () => {
    const found = kind();
    if (found === "windows") return BRAND_MARK_URIS.microsoft;
    if (!found) return null;
    return BRAND_REGISTRY[found] ?? null;
  };
  const glyph = () => DEVICE_GLYPH[kind() ?? "mac"] ?? (props.osPlatform === "linux" ? "server" : "monitor");
  return (
    <View
      testID={`device-mark-${kind() ?? "unknown"}`}
      class={`shrink-0 items-center justify-center ${props.dimmed ? "opacity-50" : ""}`}
      style={{ width: props.size, height: props.size }}
    >
      <If when={drawnBySystem()}>{(name) => <SystemIcon name={name()} size={props.size} fallback={glyph()} />}</If>
      <If when={brand()}>
        {(mark) => (
          <Mark
            src={colorScheme() === "dark" ? mark().dark : mark().light}
            style={{ width: Math.round(props.size * 0.8), height: Math.round(props.size * 0.8) }}
          />
        )}
      </If>
      <If when={!kind()}>
        <Icon name={glyph()} size={iconSizeWithin(props.size * 0.8)} tone="muted" />
      </If>
    </View>
  );
}

export function MachineMark(props: { machine?: CairnMachine | null; size: number }) {
  const cap = () => props.machine?.capabilities;
  return (
    <DeviceMark
      name={[cap()?.computerName, props.machine?.name, props.machine?.hostname].filter(Boolean).join(" ")}
      osPlatform={props.machine?.kind === "server" ? "linux" : cap()?.osPlatform}
      osDistribution={cap()?.osDistribution}
      size={props.size}
      dimmed={props.machine?.online === false}
    />
  );
}

export function projectIconName(icon?: string | null, name?: string | null): string {
  const raw = (icon ?? "").trim().toLowerCase();
  if (raw) {
    if (GLYPHS[raw]) return raw;
  }
  const n = (name ?? "").trim().toLowerCase();
  if (n.includes("调研") || n.includes("research")) return "compass";
  if (n === "x" || n.includes("social")) return "hash";
  if (n.includes("offer") || n.includes("coffee")) return "coffee";
  if (n.includes("cairn")) return "cloud";
  return "folder";
}

function brandUri(brand: BrandRef, dark: boolean): string | ImageAsset | null {
  if (brand.kind === "mark") {
    const entry = BRAND_MARK_URIS[brand.key];
    return entry ? (dark ? entry.dark : entry.light) : null;
  }
  if (brand.kind === "harness") {
    if (brand.key === "doubao") return doubaoMark;
    const entry = HARNESS_BRAND_URIS[brand.key];
    return entry ? (dark ? entry.dark : entry.light) : null;
  }
  return null;
}

function BrandIcon(props: { brand: BrandRef; size: number; ink?: BrandToneKey }) {
  const src = () =>
    brandUri(props.brand, colorScheme() === "dark") ??
    brandUri({ kind: "mark", key: "box" }, colorScheme() === "dark");
  const ink = () => (props.ink && props.brand.kind !== "harness" ? { tintColor: resolveToneColor(props.ink) } : {});
  return <Mark src={src()!} style={{ width: props.size, height: props.size, ...ink() }} />;
}

export function ModelMark(props: { provider?: string | null; modelId: string; size?: number; ink?: BrandToneKey }) {
  return <BrandIcon brand={modelBrand({ provider: props.provider, modelId: props.modelId })} size={props.size ?? 16} ink={props.ink} />;
}

export function EngineMark(props: { runtime?: string | null; size?: number }) {
  return <BrandIcon brand={engineBrand(props.runtime)} size={props.size ?? 16} />;
}

export function SourceMark(props: { provider?: string | null; runtime?: string | null; size?: number }) {
  return <BrandIcon brand={sourceBrand(props.provider, props.runtime)} size={props.size ?? 16} />;
}

export function hasEngineMark(runtime?: string | null): boolean {
  return brandUri(engineBrand(runtime), false) !== null;
}
