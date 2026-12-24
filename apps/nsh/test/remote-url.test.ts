import { expect, test } from "nsh/test";
import {
  collectRunnerInstallOrigins,
  isLoopbackOrigin,
  resolveRunnerInstallOrigin,
} from "../src/lib/remote-url";

test("isLoopbackOrigin flags loopback and malformed URLs and accepts remote origins", () => {
  expect(isLoopbackOrigin("http://127.0.0.1:4310")).toBe(true);
  expect(isLoopbackOrigin("http://localhost:4310")).toBe(true);
  expect(isLoopbackOrigin("http://app.localhost:4310")).toBe(true);
  expect(isLoopbackOrigin("http://[::1]:4310")).toBe(true);
  expect(isLoopbackOrigin("http://0.0.0.0:4310")).toBe(true);
  expect(isLoopbackOrigin("")).toBe(true);
  expect(isLoopbackOrigin("not-a-url")).toBe(true);
  expect(isLoopbackOrigin("http://192.168.1.24:4310")).toBe(false);
  expect(isLoopbackOrigin("https://mac-mini.tail1234.ts.net")).toBe(false);
});

test("collectRunnerInstallOrigins prefers public hostUrl over Tailscale and deduplicates all non-loopback routes", () => {
  const candidates = collectRunnerInstallOrigins({
    hostUrl: "https://cairn.example.com",
    tailscale: { state: "ready", url: "https://mac-mini.tail1234.ts.net" },
    routes: [
      { kind: "tailnet", url: "https://mac-mini.tail1234.ts.net" },
      { kind: "lan", url: "http://192.168.1.24:4310" },
      { kind: "lan", url: "http://127.0.0.1:4310" },
    ],
  });
  expect(candidates.map((c) => [c.source, c.origin])).toEqual([
    ["host", "https://cairn.example.com"],
    ["tailscale", "https://mac-mini.tail1234.ts.net"],
    ["lan", "http://192.168.1.24:4310"],
  ]);
  expect(
    resolveRunnerInstallOrigin({
      hostUrl: "https://cairn.example.com",
      tailscale: { state: "ready", url: "https://mac-mini.tail1234.ts.net" },
      routes: [],
    }),
  ).toEqual({ origin: "https://cairn.example.com", source: "host", loopbackOnly: false });
});

test("resolveRunnerInstallOrigin falls back to ready tailscale then https/http routes when hostUrl is loopback", () => {
  expect(
    resolveRunnerInstallOrigin({
      hostUrl: "http://127.0.0.1:4310",
      tailscale: { state: "ready", url: "https://mac-mini.tail1234.ts.net" },
      routes: [{ kind: "lan", url: "http://192.168.1.24:4310" }],
    }),
  ).toEqual({ origin: "https://mac-mini.tail1234.ts.net", source: "tailscale", loopbackOnly: false });

  expect(
    resolveRunnerInstallOrigin({
      hostUrl: "http://127.0.0.1:4310",
      tailscale: { state: "off", url: null },
      routes: [
        { kind: "lan", url: "http://192.168.1.24:4310" },
        { kind: "tailnet", url: "https://mac-mini.tail1234.ts.net:8443" },
      ],
    }),
  ).toEqual({ origin: "https://mac-mini.tail1234.ts.net:8443", source: "tailnet", loopbackOnly: false });

  expect(
    resolveRunnerInstallOrigin({
      hostUrl: "http://127.0.0.1:4310",
      tailscale: { state: "not-connected", url: null },
      routes: [{ kind: "lan", url: "http://192.168.1.24:4310" }],
    }),
  ).toEqual({ origin: "http://192.168.1.24:4310", source: "lan", loopbackOnly: false });
});

test("resolveRunnerInstallOrigin never falls back to loopback host or loopback routes", () => {
  expect(
    resolveRunnerInstallOrigin({
      hostUrl: "http://127.0.0.1:4310",
      tailscale: { state: "ready", url: "http://127.0.0.1:4310" },
      routes: [{ kind: "lan", url: "http://localhost:4310" }],
    }),
  ).toEqual({ origin: null, source: null, loopbackOnly: true });
});
