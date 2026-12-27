import type { CairnMachine } from "../api/types";
import { projectColorValue } from "../lib/project-colors";
import { Canvas, type CanvasRenderingContext2D, cleanup, colorScheme, context, Image, type ImageAsset, type ImageStyle, platform, signal, Text, token, View } from "nsh";
import deviceAndroidIcon from "../../assets/device-android.svg";
import deviceIpadIcon from "../../assets/device-ipad.svg";
import deviceImacIcon from "../../assets/device-imac.svg";
import deviceIphoneIcon from "../../assets/device-iphone.svg";
import deviceMacMiniIcon from "../../assets/device-mac-mini.svg";
import deviceMacProIcon from "../../assets/device-mac-pro.svg";
import deviceMacStudioIcon from "../../assets/device-mac-studio.svg";
import deviceMacbookAirIcon from "../../assets/device-macbook-air.svg";
import deviceMacbookProIcon from "../../assets/device-macbook-pro.svg";
import doubaoMark from "../../assets/doubao.png";
import type { ToastTone } from "../lib/toast";
import { type BrandRef, engineBrand, modelBrand, sourceBrand } from "../lib/brand-identity";
import { deviceKind, type DeviceKind, type SystemIconName, systemIcons, type SystemSymbolName, systemSymbolTemplates } from "../lib/system-icons";
import { BRAND_MARK_URIS } from "./brand-marks";
import { BRAND_REGISTRY } from "./brand-registry";
import { HARNESS_BRAND_URIS } from "./harness-icons";
import { GLYPHS } from "./glyph-registry";
import { ICON_SPECS, sfSymbolFor } from "./icon-registry";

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
    case "viewer": return token("viewer-foreground");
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

export function Mark(props: { src: string | ImageAsset; style: ImageStyle; testID?: string }) {
  const gate = MarksShown();
  if (!gate) return <Image testID={props.testID} src={props.src} style={props.style} />;
  let done: (() => void) | undefined;
  const end = () => done?.();
  cleanup(end);
  return (
    <Image
      testID={props.testID}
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

export function resolveIconRender(
  name: string,
  opts: { os: string; ink: string; sfTemplate?: string },
): { kind: "sf-symbol" | "lucide"; sfSymbol: string; lucide: string; src: string; tintColor?: string } {
  const spec = ICON_SPECS[name] ?? ICON_SPECS.folder!;
  if ((opts.os === "macos" || opts.os === "ios") && opts.sfTemplate) {
    return { kind: "sf-symbol", sfSymbol: spec.sfSymbol, lucide: spec.lucide, src: opts.sfTemplate, tintColor: opts.ink };
  }
  const body = GLYPHS[name] ?? GLYPHS.folder!;
  return {
    kind: "lucide",
    sfSymbol: spec.sfSymbol,
    lucide: spec.lucide,
    src: svgUri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none">${body.replaceAll("currentColor", opts.ink)}</svg>`),
  };
}

export function Icon(props: { name: string; size?: IconSize; tone?: BrandToneKey; color?: string }) {
  const resolved = () => {
    const ink = props.color ?? resolveToneColor(props.tone ?? "muted");
    return resolveIconRender(props.name, {
      os: platform.os,
      ink,
      sfTemplate: systemSymbolTemplates()[sfSymbolFor(props.name)],
    });
  };
  const s = () => props.size ?? 16;
  return (
    <Mark
      src={resolved().src}
      style={{
        width: s(),
        height: s(),
        ...(resolved().tintColor ? { tintColor: resolved().tintColor } : {}),
      }}
    />
  );
}

const GAUGE_TICKS = 23;
const GAUGE_FROM_DEG = 194;
const GAUGE_SWEEP_DEG = 208;

export function DiskGauge(props: { percent: number; tone: BrandToneKey }) {
  const draw = (cx: CanvasRenderingContext2D, size: { width: number; height: number }) => {
    const lit = (props.percent / 100) * GAUGE_TICKS;
    const on = resolveToneColor(props.tone);
    const off = resolveToneColor("muted");
    cx.save();
    cx.scale(size.width / 48, size.height / 32);
    cx.lineWidth = 2;
    cx.lineCap = "round";
    for (let i = 0; i < GAUGE_TICKS; i += 1) {
      const at = ((GAUGE_FROM_DEG - (i * GAUGE_SWEEP_DEG) / (GAUGE_TICKS - 1)) * Math.PI) / 180;
      const cos = Math.cos(at);
      const sin = Math.sin(at);
      cx.beginPath();
      cx.moveTo(24 + 19.6 * cos, 24 - 19.6 * sin);
      cx.lineTo(24 + 22.2 * cos, 24 - 22.2 * sin);
      cx.strokeStyle = i < lit ? on : off;
      cx.globalAlpha = i + 1 <= lit ? 1 : i < lit ? Math.max(0.25, lit - i) : 0.25;
      cx.stroke();
    }
    cx.restore();
  };
  return <Canvas style={{ width: 48, height: 32 }} draw={draw} />;
}

const SEAL_MARK: Record<ToastTone, string> = {
  ok: "M5.5 9.25 7.75 11.5 12.5 6.5",
  info: "M9 8.5V12.75M9 5.5v.01",
  warn: "M9 5V9.75M9 12.6v.01",
  error: "M9 5V9.75M9 12.6v.01",
};

export function NoticeSeal(props: { size: number; color: string; tone: ToastTone }) {
  const uri = () =>
    svgUri(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 18" fill="none"><mask id="m"><rect width="18" height="18" fill="white"/><path d="${SEAL_MARK[props.tone]}" stroke="black" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></mask><circle cx="9" cy="9" r="9" fill="${props.color}" mask="url(#m)"/></svg>`,
    );
  return <Mark src={uri()} style={{ width: props.size, height: props.size }} />;
}

const UPDATE_RING_R = 6.2;

export function UpdateProgressRing(props: { progress: number; size?: number; color?: string }) {
  const side = () => props.size ?? 16;
  const draw = (cx: CanvasRenderingContext2D, size: { width: number; height: number }) => {
    const clamped = Math.max(0, Math.min(1, props.progress));
    const ink = props.color ?? token("update-accent");
    const track = resolveToneColor("muted");
    cx.save();
    cx.scale(size.width / 16, size.height / 16);
    cx.beginPath();
    cx.arc(8, 8, UPDATE_RING_R, 0, Math.PI * 2);
    cx.strokeStyle = track;
    cx.globalAlpha = 0.24;
    cx.lineWidth = 1.6;
    cx.stroke();
    cx.globalAlpha = 1;
    if (clamped > 0) {
      cx.beginPath();
      const start = -Math.PI / 2;
      cx.arc(8, 8, UPDATE_RING_R, start, clamped >= 1 ? start + Math.PI * 2 : start + Math.PI * 2 * clamped);
      cx.strokeStyle = ink;
      cx.lineWidth = 1.6;
      cx.lineCap = "round";
      cx.stroke();
    }
    cx.beginPath();
    cx.moveTo(8, 5.2);
    cx.lineTo(8, 10.3);
    cx.moveTo(6.1, 8.6);
    cx.lineTo(8, 10.5);
    cx.lineTo(9.9, 8.6);
    cx.strokeStyle = ink;
    cx.lineWidth = 1.35;
    cx.lineCap = "round";
    cx.lineJoin = "round";
    cx.stroke();
    cx.restore();
  };
  return <Canvas style={{ width: side(), height: side() }} draw={draw} />;
}

export function SendArrow(props: { tone: BrandToneKey }) {
  const uri = () =>
    svgUri(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none"><path d="M3.4 5.7 8 1l4.6 4.7M8 1v14" stroke="${resolveToneColor(props.tone)}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    );
  return <Mark src={uri()} style={{ width: 16, height: 16 }} />;
}

const COMPOSER_PATHS = {
  send: { box: 16, path: "M3.4 5.7 8 1l4.6 4.7M8 1v14" },
  talk: { box: 16, path: "M1.75 6.6v2.8M4.875 4v8M8 1v14M11.125 4v8M14.25 6.6v2.8" },
} as const;

export type ComposerMarkName = keyof typeof COMPOSER_PATHS | "dictate" | "muted";

export function ComposerMark(props: { name: ComposerMarkName; tone: BrandToneKey; size?: number }) {
  if (props.name === "dictate" || props.name === "muted") {
    return (
      <Icon
        name={props.name === "dictate" ? "microphone" : "microphone-off"}
        size={iconSizeWithin(props.size ?? 16)}
        tone={props.tone}
      />
    );
  }
  const uri = () => {
    const { box, path } = COMPOSER_PATHS[props.name as keyof typeof COMPOSER_PATHS];
    const edge = 8 - box / 2;
    return svgUri(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${edge} ${edge} ${box} ${box}" fill="none"><path d="${path}" stroke="${resolveToneColor(props.tone)}" stroke-width="${(1.5 * box) / 16}" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    );
  };
  return <Mark src={uri()} style={{ width: props.size ?? 16, height: props.size ?? 16 }} />;
}

export function DocumentShape(props: { height: number; ext?: string }) {
  const letters = () => (props.ext ?? "").toUpperCase().slice(0, 4);
  const paper = () => ({
    top: token("paper-top"),
    bottom: token("paper-bottom"),
    flap: token("paper-flap"),
    ink: token("paper-ink"),
  });
  const width = () => (props.height * 33) / 44;
  const uri = () =>
    svgUri(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 33 44"><defs><linearGradient id="p" x1="0" y1="0" x2="0" y2="1"><stop stop-color="${paper().top}"/><stop offset="1" stop-color="${paper().bottom}"/></linearGradient></defs><path d="M5 0H21L33 12V39A5 5 0 0 1 28 44H5A5 5 0 0 1 0 39V5A5 5 0 0 1 5 0Z" fill="url(#p)"/><path d="M21 0L33 12H25A4 4 0 0 1 21 8Z" fill="${paper().flap}"/></svg>`,
    );
  return (
    <View style={{ width: width(), height: props.height }}>
      <Mark src={uri()} style={{ width: width(), height: props.height }} />
      <If when={letters()}>
        <Text
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: props.height * 0.13,
            textAlign: "center",
            color: paper().ink,
            fontSize: props.height * (letters().length > 3 ? 0.2 : 0.235),
            lineHeight: props.height * 0.26,
            fontWeight: "700",
            numberOfLines: 1,
          }}
        >
          {letters()}
        </Text>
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

export function AppMark(props: { slug: string; name?: string; size: number }) {
  const known = () => BRAND_REGISTRY[normalizeBrandSlug(props.slug)];
  return (
    <If when={known()} else={<Icon name="plug" size={iconSizeWithin(props.size)} tone="fg" />}>
      {(entry) => (
        <Mark
          src={colorScheme() === "dark" ? entry().dark : entry().light}
          style={{ width: props.size, height: props.size, objectFit: "contain" }}
        />
      )}
    </If>
  );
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

const FALLBACK_MAC_ICONS: Partial<Record<SystemIconName, ImageAsset>> = {
  "mac-mini": deviceMacMiniIcon,
  "mac-studio": deviceMacStudioIcon,
  "mac-pro": deviceMacProIcon,
  "macbook-air": deviceMacbookAirIcon,
  "macbook-pro": deviceMacbookProIcon,
  imac: deviceImacIcon,
  mac: deviceMacbookProIcon,
};

export const HARDWARE_FALLBACK_KINDS: ReadonlySet<DeviceKind> = new Set(
  Object.keys(FALLBACK_MAC_ICONS) as DeviceKind[],
);

export function SystemIcon(props: { name: SystemIconName; size: number; fallback: string }) {
  const src = () => systemIcons()[props.name];
  const bundled = () => FALLBACK_MAC_ICONS[props.name] ?? null;
  return (
    <>
      <If when={src()}>{(uri) => <Mark testID={`device-mark-asset-${props.name}`} src={uri()} style={{ width: props.size, height: props.size }} />}</If>
      <If when={!src() ? bundled() : null}>{(asset) => <Mark testID={`device-mark-asset-${props.name}`} src={asset()} style={{ width: props.size, height: props.size }} />}</If>
      <If when={!src() && !bundled()}>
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
  const uri = () => systemSymbolTemplates()[props.name] ?? null;
  const ink = () => props.color ?? (props.inverted ? token("background") : token("foreground"));
  return (
    <>
      <If when={uri()}>{(src) => <Mark src={src()} style={{ width: props.size, height: props.size, tintColor: ink() }} />}</If>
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
]);

const MOBILE_HARDWARE_ICONS: Partial<Record<DeviceKind, ImageAsset>> = {
  iphone: deviceIphoneIcon,
  ipad: deviceIpadIcon,
  android: deviceAndroidIcon,
};

export function DeviceMark(props: {
  name: string;
  osPlatform?: string | null;
  osDistribution?: string | null;
  size: number;
  dimmed?: boolean;
}) {
  const kind = () => deviceKind(props.name, props.osPlatform, props.osDistribution);
  const hardwareIcon = (): ImageAsset | null => {
    const found = kind();
    return found ? (MOBILE_HARDWARE_ICONS[found] ?? null) : null;
  };
  const drawnBySystem = (): SystemIconName | null => {
    if (hardwareIcon()) return null;
    const found = kind();
    return found && SYSTEM_DEVICE_KINDS.has(found) ? (found as SystemIconName) : null;
  };
  const brand = () => {
    if (hardwareIcon()) return null;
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
      <If when={hardwareIcon()}>{(src) => <Mark src={src()} style={{ width: props.size, height: props.size }} />}</If>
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
  if (n.includes("\u8c03\u7814") || n.includes("research")) return "compass";
  if (n === "x" || n.includes("social")) return "hash";
  if (n.includes("offer") || n.includes("coffee")) return "coffee";
  if (n.includes("cairn")) return "cloud";
  return "folder";
}

export function ProjectMark(props: { project?: { icon?: string | null; name?: string | null; color?: string | null } | null; size: IconSize; tone?: BrandToneKey }) {
  return (
    <Icon
      name={projectIconName(props.project?.icon, props.project?.name)}
      size={props.size}
      tone={props.tone ?? "fg"}
      color={projectColorValue(props.project?.color, colorScheme() === "dark")}
    />
  );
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
