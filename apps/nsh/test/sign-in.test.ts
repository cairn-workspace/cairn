import { expect, test } from "nsh/test";
import { normalizeServerUrl, signInFailure, unreachable } from "../src/lib/sign-in";

test("an address without a scheme gets https, and a local one gets http", () => {
  expect(normalizeServerUrl(" cairn.example.com/ ")).toBe("https://cairn.example.com");
  expect(normalizeServerUrl("http://cairn.example.com//")).toBe("http://cairn.example.com");
  expect(normalizeServerUrl("localhost:8787")).toBe("http://localhost:8787");
  expect(normalizeServerUrl("100.83.1.2:8787")).toBe("http://100.83.1.2:8787");
  expect(normalizeServerUrl("100.200.1.2")).toBe("https://100.200.1.2");
  expect(normalizeServerUrl("  ")).toBe("");
});

test("each failed sign-in says what to do next", () => {
  const url = "https://cairn.example.com";
  expect(signInFailure("password", 401, "wrong-password", url)).toContain("密码不对");
  expect(signInFailure("code", 401, null, url)).toContain("重新生成");
  expect(signInFailure("token", 401, null, url)).toContain("已失效");
  expect(signInFailure("password", 409, "password-not-set", url)).toContain("改用配对码");
  expect(signInFailure("password", 429, "rate-limited", url)).toContain("稍后再试");
  expect(signInFailure("password", 404, null, url)).toContain("cairn.example.com 不是 Cairn 服务器");
  expect(signInFailure("password", 502, null, url)).toContain("502");
  expect(unreachable(url)).toBe("连不上 cairn.example.com，请检查地址和网络。");
});
