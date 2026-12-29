import { describe, expect, test } from "nsh/test";
import {
  defaultAppOpenCommand,
  getPlatformCapabilityState,
  isMacDesktop,
  isPlatformCapabilityNative,
  isWindowsDesktop,
  localHostConfigPath,
  normalizeDesktopOs,
  PLATFORM_CAPABILITIES,
  quickLookCommand,
} from "../src/lib/platform/index";

describe("platform adapter and capabilities manifest", () => {
  test("normalizes macOS, Windows, and Linux OS identifiers", () => {
    expect(normalizeDesktopOs("macos")).toBe("macos");
    expect(normalizeDesktopOs("darwin")).toBe("macos");
    expect(normalizeDesktopOs("windows")).toBe("windows");
    expect(normalizeDesktopOs("win32")).toBe("windows");
    expect(normalizeDesktopOs("linux")).toBe("linux");
  });

  test("evaluates 4-state capabilities across macOS, Windows, and Linux", () => {
    expect(getPlatformCapabilityState("system_voice_tts", "macos")).toBe("native");
    expect(getPlatformCapabilityState("system_voice_tts", "windows")).toBe("native");
    expect(getPlatformCapabilityState("system_voice_tts", "linux")).toBe("fallback");

    expect(getPlatformCapabilityState("macos_cua_permissions", "macos")).toBe("os_only");
    expect(getPlatformCapabilityState("macos_cua_permissions", "windows")).toBe("fallback");

    expect(isPlatformCapabilityNative("hardware_gpu_detection", "windows")).toBe(true);
    expect(isPlatformCapabilityNative("appkit_native_controls", "windows")).toBe(false);
    expect(Object.keys(PLATFORM_CAPABILITIES).length).toBeGreaterThanOrEqual(9);
  });

  test("provides consistent desktop path and opener parity for macOS and Windows", () => {
    expect(isMacDesktop("macos")).toBe(true);
    expect(isMacDesktop("windows")).toBe(false);
    expect(isWindowsDesktop("windows")).toBe(true);
    expect(isWindowsDesktop("macos")).toBe(false);

    expect(localHostConfigPath("/Users/alice", "macos")).toBe(
      "/Users/alice/Library/Application Support/com.xiechimon.cairn/cairn-host.json",
    );
    expect(localHostConfigPath("C:/Users/alice", "windows", { APPDATA: "D:/Roaming" })).toBe(
      "D:/Roaming/com.xiechimon.cairn/cairn-host.json",
    );

    expect(defaultAppOpenCommand("/tmp/a.txt", "macos")?.command).toBe("/bin/zsh");
    expect(defaultAppOpenCommand("C:/a.txt", "windows")).toEqual({
      command: "cmd.exe",
      args: ["/c", "start", "", "C:/a.txt"],
    });
    expect(quickLookCommand("C:/a.txt", "windows")).toEqual({
      command: "cmd.exe",
      args: ["/c", "start", "", "C:/a.txt"],
    });
    expect(quickLookCommand("/tmp/a.txt", "macos")).toEqual({
      command: "/usr/bin/qlmanage",
      args: ["-p", "/tmp/a.txt"],
    });
  });
});
