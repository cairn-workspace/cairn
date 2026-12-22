import { expect, test } from "nsh/test";
import { accountDisplay } from "../src/lib/accounts";
import { deviceKind, linuxDistroLabel } from "../src/lib/system-icons";

test("the system decides the device picture first, the name only refines a Mac or a device that reports no system", () => {
  expect(deviceKind("Ian’s Mac mini", "darwin")).toBe("mac-mini");
  expect(deviceKind("xmon's MacBook Air", "darwin")).toBe("macbook-air");
  expect(deviceKind("studio-box", "darwin")).toBe("mac");
  expect(deviceKind("my iPhone tether", "darwin")).toBe("mac");
  expect(deviceKind("mac-mini-clone", "linux")).toBe("linux");
  expect(deviceKind("tw-dev", "linux", "ubuntu")).toBe("ubuntu");
  expect(deviceKind("build-box", "linux", "arch")).toBe("arch");
  expect(deviceKind("tumble", "linux", "opensuse-tumbleweed")).toBe("opensuse");
  expect(deviceKind("mystery", "linux", "unknown-os")).toBe("linux");
  expect(linuxDistroLabel("ubuntu")).toBe("Ubuntu");
  expect(linuxDistroLabel("arch")).toBe("Arch Linux");
  expect(linuxDistroLabel(undefined)).toBe("Linux");
  expect(deviceKind("work", "win32")).toBe("windows");
  expect(deviceKind("iPhone")).toBe("iphone");
  expect(deviceKind("Pixel 9")).toBe("android");
  expect(deviceKind("Mac 桌面端")).toBe("mac");
  expect(deviceKind("living room")).toBe(null);
});

test("accountDisplay hides raw numeric IDs, promotes custom labels, and marks quota support", () => {
  expect(accountDisplay({ id: "a", identity: "ID 123456", label: "豆包" }, "doubao")).toEqual({
    primary: "豆包",
    secondary: null,
    supportsQuota: false,
  });
  expect(accountDisplay({ id: "b", identity: "me@example.com", label: "工作号" }, "codex")).toEqual({
    primary: "工作号",
    secondary: "me@example.com",
    supportsQuota: true,
  });
  expect(accountDisplay({ id: "c", identity: "me@example.com", label: "Claude" }, "claude")).toEqual({
    primary: "me@example.com",
    secondary: null,
    supportsQuota: true,
  });
  expect(accountDisplay({ id: "d", identity: null, label: "CodeBuddy" }, "codebuddy").supportsQuota).toBe(false);
});
