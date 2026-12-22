import { expect, test } from "nsh/test";
import { repeatsEarlierAccount } from "../src/lib/accounts";
import { deviceKind } from "../src/lib/system-icons";

test("the system decides the device picture first, the name only refines a Mac or a device that reports no system", () => {
  expect(deviceKind("Ian’s Mac mini", "darwin")).toBe("mac-mini");
  expect(deviceKind("xmon's MacBook Air", "darwin")).toBe("macbook-air");
  expect(deviceKind("studio-box", "darwin")).toBe("mac");
  expect(deviceKind("my iPhone tether", "darwin")).toBe("mac");
  expect(deviceKind("mac-mini-clone", "linux")).toBe("linux");
  expect(deviceKind("work", "win32")).toBe("windows");
  expect(deviceKind("iPhone")).toBe("iphone");
  expect(deviceKind("Pixel 9")).toBe("android");
  expect(deviceKind("Mac 桌面端")).toBe("mac");
  expect(deviceKind("living room")).toBe(null);
});

test("only the later of two identical logins counts as repeated", () => {
  const accounts = [
    { id: "a", identity: "Me@x.dev", plan: "pro" },
    { id: "b", identity: "me@x.dev", plan: "pro" },
    { id: "c", identity: "me@x.dev", plan: "team" },
    { id: "d", identity: null, label: "Codex" },
    { id: "e", identity: null, label: "Codex" },
  ];
  expect(accounts.map((a) => repeatsEarlierAccount(accounts, a))).toEqual([false, true, false, false, false]);
});
