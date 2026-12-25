import type { TerminalPalette } from "nsh/base";

export const TERMINAL_SCROLLBACK = 5000;

const LIGHT_ANSI = [
  "#161618",
  "#c62828",
  "#15803d",
  "#9a6700",
  "#1d4ed8",
  "#7e22ce",
  "#0e7490",
  "#52525b",
  "#6b6b73",
  "#dc2626",
  "#16a34a",
  "#b45309",
  "#2563eb",
  "#9333ea",
  "#0284c7",
  "#18181b",
];

const DARK_ANSI = [
  "#27272a",
  "#f87171",
  "#4ade80",
  "#fbbf24",
  "#60a5fa",
  "#c084fc",
  "#22d3ee",
  "#d4d4d8",
  "#71717a",
  "#fca5a5",
  "#86efac",
  "#fde047",
  "#93c5fd",
  "#d8b4fe",
  "#67e8f9",
  "#f5f5f7",
];

export function terminalPalette(scheme: "light" | "dark"): TerminalPalette {
  if (scheme === "dark") {
    return {
      foreground: "#f0f0f3",
      background: "#111113",
      ansi: [...DARK_ANSI],
    };
  }
  return {
    foreground: "#161618",
    background: "#ffffff",
    ansi: [...LIGHT_ANSI],
  };
}

export function terminalFontFamily(os: string): string {
  if (os === "windows") {
    return "'JetBrainsMono Nerd Font', 'CaskaydiaCove Nerd Font', 'Cascadia Mono', 'Consolas', 'Microsoft YaHei UI', monospace";
  }
  if (os === "linux") {
    return "'JetBrainsMono Nerd Font', 'MesloLGS NF', 'DejaVu Sans Mono', 'Noto Sans Mono CJK SC', monospace";
  }
  return "'JetBrainsMono Nerd Font', 'MesloLGS NF', 'Hack Nerd Font', 'SF Mono', 'Menlo', 'PingFang SC', 'Hiragino Sans GB', monospace";
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function sanitizeShellPath(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || !trimmed.startsWith("/") || /[\r\n\0]/.test(trimmed)) return "/bin/zsh";
  return trimmed;
}

export function resolveLocalShellLaunch(opts: {
  os: string;
  envShell?: string | null;
  cols: number;
  rows: number;
}): { command: string; args: string[] } | null {
  if (opts.os !== "macos") return null;
  const cols = Math.max(10, Math.floor(opts.cols));
  const rows = Math.max(4, Math.floor(opts.rows));
  const shell = sanitizeShellPath(opts.envShell);
  const name = shell.split("/").pop() ?? "zsh";
  const shellCmd =
    name === "zsh"
      ? `stty cols ${cols} rows ${rows}; exec ${shellQuote(shell)} -o no_prompt_sp -i`
      : `stty cols ${cols} rows ${rows}; exec ${shellQuote(shell)} -i`;
  return {
    command: "/usr/bin/script",
    args: ["-q", "/dev/null", "/bin/zsh", "-c", shellCmd],
  };
}
