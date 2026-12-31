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
  platformSystemSummary,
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

  test("normalizes Windows 10 and Windows 11 kernel build numbers in platformSystemSummary", () => {
    expect(platformSystemSummary("x86_64", "windows", "10.0.19045")).toBe("Windows 10 x86_64");
    expect(platformSystemSummary("x86_64", "windows", "10.0.22000")).toBe("Windows 11 x86_64");
    expect(platformSystemSummary("x86_64", "windows", "10.0.26200")).toBe("Windows 11 x86_64");
    expect(platformSystemSummary("arm64", "macos", "15.4")).toBe("macOS 15.4 arm64");
    expect(platformSystemSummary("x86_64", "linux", "0.0")).toBe("linux x86_64");
  });
});
