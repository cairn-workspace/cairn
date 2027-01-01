import { currentPlatformOs } from "./platform/index";
import { OWN_BROWSER_EXTENSION_URL } from "../../../../packages/shared/src/protocol/own-browser";
import type { CreateStdioMcpInput } from "../api/settings-and-integrations";
import type { CairnMachine, ComputerRecord } from "../api/types";
import { t } from "../i18n";
import { appBrowsers, isSelfMachine, orderMachines } from "./machine-surfaces";
import { isMobileDevice } from "./mobile-device";

export type LocalMcpPresetId = "mobile-mcp" | "iphone-use";

export type LocalMcpPlatform = "macos" | "windows" | "linux";

export interface LocalMcpPreset {
  readonly id: LocalMcpPresetId;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly icon: "smartphone";
  readonly command: string;
  readonly args: readonly string[];
  readonly docsUrl: string;
  readonly githubLabel: string;
  readonly hint: string;
  readonly installCommand?: string;
  readonly platforms?: readonly LocalMcpPlatform[];
  readonly matchTokens: readonly string[];
}

export const LOCAL_MCP_PRESETS: readonly LocalMcpPreset[] = [
  {
    id: "mobile-mcp",
    slug: "mobile-mcp",
    name: "Mobile MCP",
    get description() { return t("devices.mcp.mobileMcpDescription"); },
    icon: "smartphone",
    command: "npx",
    args: ["-y", "@mobilenext/mobile-mcp@latest"],
    docsUrl: "https://github.com/mobile-next/mobile-mcp",
    get githubLabel() { return t("devices.mcp.mobileMcpGithub"); },
    get hint() { return t("devices.mcp.mobileMcpHint"); },
    matchTokens: ["mobile-mcp", "@mobilenext/mobile-mcp"],
  },
  {
    id: "iphone-use",
    slug: "iphone-use",
    name: "iPhone Use",
    get description() { return t("devices.mcp.iphoneUseDescription"); },
    icon: "smartphone",
    command: "~/Applications/iPhoneUse.app/Contents/MacOS/iphone-use-mcp",
    args: [],
    docsUrl: "https://github.com/leeguooooo/iphone-use",
    get githubLabel() { return t("devices.mcp.iphoneUseGithub"); },
    get hint() { return t("devices.mcp.iphoneUseHint"); },
    installCommand: "curl -fsSL https://raw.githubusercontent.com/leeguooooo/iphone-use/main/install.sh | sh",
    platforms: ["macos"],
    matchTokens: ["iphone-use", "iphone-use-mcp"],
  },
];

export function localMcpPresetsForOs(os: string = currentPlatformOs()): LocalMcpPreset[] {
  const isMac = os === "macos";
  return LOCAL_MCP_PRESETS.filter(
    (preset) => !preset.platforms || preset.platforms.includes(os as LocalMcpPlatform),
  ).map((preset) =>
    preset.id === "mobile-mcp"
      ? {
          ...preset,
          description: isMac
            ? t("devices.mcp.mobileMcpDescription")
            : t("devices.mcp.mobileMcpAndroidDescription"),
        }
      : preset,
  );
}

export function getLocalMcpPreset(id: LocalMcpPresetId): LocalMcpPreset {
  const found = LOCAL_MCP_PRESETS.find((preset) => preset.id === id);
  if (!found) throw new Error(`Unknown local MCP preset: ${id}`);
  return found;
}

export interface ConnectedLocalMcp {
  readonly id: string;
  readonly slug: string;
  readonly label: string;
  readonly transport: string;
  readonly status: string;
  readonly command?: string;
  readonly args: readonly string[];
}

export function parseConnectedLocalMcps(data: unknown): ConnectedLocalMcp[] {
  const list = Array.isArray(data)
    ? data
    : ((data as { connectors?: unknown[] } | undefined)?.connectors ?? []);
  return list.map((item, idx) => {
    const rec = item as Record<string, unknown>;
    const rawArgs = Array.isArray(rec.args) ? rec.args.filter((a): a is string => typeof a === "string") : [];
    return {
      id: String(rec.id ?? idx),
      slug: String(rec.slug ?? rec.label ?? "").toLowerCase(),
      label: String(rec.label ?? rec.slug ?? "MCP"),
      transport: String(rec.transport ?? "mcp").toLowerCase(),
      status: String(rec.status ?? ""),
      command: typeof rec.command === "string" ? rec.command : undefined,
      args: rawArgs,
    };
  });
}

export function findConnectedPreset(
  connectors: readonly ConnectedLocalMcp[],
  preset: LocalMcpPreset,
): ConnectedLocalMcp | null {
  for (const conn of connectors) {
    if (conn.slug === preset.slug) return conn;
    const haystack = [conn.slug, conn.label, conn.command ?? "", ...conn.args].join(" ").toLowerCase();
    if (preset.matchTokens.some((token) => haystack.includes(token))) return conn;
  }
  return null;
}

export function parseStdioArgs(raw: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaping = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        out.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (escaping) current += "\\";
  if (current.length > 0) out.push(current);
  return out;
}

export function formatStdioArgs(args: readonly string[]): string {
  return args
    .map((arg) => (/[\s"']/.test(arg) ? `"${arg.replace(/["\\]/g, "\\$&")}"` : arg))
    .join(" ");
}

export function buildStdioConnectorBody(input: {
  slug: string;
  label: string;
  command: string;
  argsText: string;
}): CreateStdioMcpInput {
  return {
    slug: input.slug.trim().toLowerCase(),
    label: input.label.trim().slice(0, 80),
    command: input.command.trim(),
    args: parseStdioArgs(input.argsText),
  };
}

const MOBILE_HINTS = ["iphone", "ipad", "ios", "android", "simulator", "emulator", "mobile"];

export function isMobileOrSimulatorMachine(
  machine: Pick<CairnMachine, "name" | "hostname" | "kind" | "capabilities">,
): boolean {
  const text = [
    machine.kind,
    machine.capabilities?.osPlatform,
    machine.capabilities?.computerName,
    machine.name,
    machine.hostname,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return MOBILE_HINTS.some((hint) => text.includes(hint));
}

export function eligibleBrowserMachines(machines: readonly CairnMachine[]): CairnMachine[] {
  return orderMachines(machines).filter(
    (m) => Boolean(m.online) && !isMobileDevice(m) && !isMobileOrSimulatorMachine(m),
  );
}

export function deviceEntryIconName(
  machine: Pick<CairnMachine, "name" | "hostname" | "kind" | "capabilities">,
): "monitor" | "smartphone" {
  return isMobileOrSimulatorMachine(machine) ? "smartphone" : "monitor";
}

export interface BrowserCapabilitySummary {
  readonly ownChromeReady: boolean;
  readonly activeAppBrowsers: number;
  readonly extensionUrl: string;
}

export function describeBrowserCapability(opts: {
  machines: readonly CairnMachine[];
  computers: readonly ComputerRecord[];
  selfMachineId?: string | null;
}): BrowserCapabilitySummary {
  const self = opts.machines.find((m) => isSelfMachine(m, opts.selfMachineId));
  const ownChromeReady = Boolean(
    self?.capabilities?.ownBrowser === true ||
      opts.machines.some((m) => m.online && m.capabilities?.ownBrowser === true),
  );
  const activeAppBrowsers = appBrowsers(opts.computers).length;
  return {
    ownChromeReady,
    activeAppBrowsers,
    extensionUrl: OWN_BROWSER_EXTENSION_URL,
  };
}
