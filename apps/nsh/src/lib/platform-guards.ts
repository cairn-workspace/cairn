import { platform } from "nsh";

export function isMacDesktop(os: string = platform.os): boolean {
  return os === "macos";
}

export function localHostConfigPath(
  home: string,
  os: string = platform.os,
  env?: Record<string, string | undefined>,
): string {
  if (os === "macos") {
    return `${home}/Library/Application Support/com.xiechimon.cairn/cairn-host.json`;
  }
  if (os === "windows") {
    const base = env?.APPDATA || `${home}/AppData/Roaming`;
    return `${base}/com.xiechimon.cairn/cairn-host.json`;
  }
  const base = env?.XDG_CONFIG_HOME || `${home}/.config`;
  return `${base}/com.xiechimon.cairn/cairn-host.json`;
}

export function defaultAppOpenCommand(
  path: string,
  os: string = platform.os,
): { command: string; args: string[] } | null {
  if (os === "macos") {
    return { command: "/bin/zsh", args: ["-c", 'exec /usr/bin/open -- "$1"', "open", path] };
  }
  if (os === "linux") {
    return { command: "xdg-open", args: [path] };
  }
  if (os === "windows") {
    return { command: "cmd.exe", args: ["/c", "start", "", path] };
  }
  return null;
}

export function quickLookCommand(
  path: string,
  os: string = platform.os,
): { command: string; args: string[] } | null {
  if (os === "macos") {
    return { command: "/usr/bin/qlmanage", args: ["-p", path] };
  }
  return defaultAppOpenCommand(path, os);
}
