import { expect, test } from "nsh/test";
import { engineBrand, executionBrand, modelBrand, sourceBrand } from "../src/lib/brand-identity";
import { providerName } from "../src/lib/format";
import { hasEngineMark, hasExecutionMark } from "../src/ui/icons";

test("a model shows its own family's mark, whichever provider serves it, as the web app does", () => {
  expect(modelBrand({ provider: "opencode-go", modelId: "claude-haiku-5-5" })).toEqual({ kind: "mark", key: "claude" });
  expect(modelBrand({ provider: "antigravity", modelId: "gemini-helium" })).toEqual({ kind: "mark", key: "gemini" });
  expect(modelBrand({ provider: "codex", modelId: "gpt-6-luna" })).toEqual({ kind: "mark", key: "openai" });
  expect(modelBrand({ provider: "opencode-go", modelId: "deepseek-v4.1-flash" })).toEqual({ kind: "mark", key: "deepseek" });
  expect(modelBrand({ provider: "opencode-go", modelId: "iceman-contributor-free" })).toEqual({ kind: "box" });
  expect(modelBrand({ provider: "acp:doubao", modelId: "person-seed" })).toEqual({ kind: "harness", key: "doubao" });
});

test("Codex the runtime is OpenAI's mark and a provider preset wins over its runtime", () => {
  expect(engineBrand("codex")).toEqual({ kind: "mark", key: "openai" });
  expect(engineBrand("claude")).toEqual({ kind: "mark", key: "claude" });
  expect(engineBrand("claude-code")).toEqual({ kind: "mark", key: "claude" });
  expect(engineBrand("opencode")).toEqual({ kind: "mark", key: "opencode" });
  expect(engineBrand("minimax-code")).toEqual({ kind: "mark", key: "minimax" });
  expect(engineBrand("antigravity")).toEqual({ kind: "mark", key: "antigravity" });
  expect(sourceBrand("opencode-go", "pi")).toEqual({ kind: "mark", key: "opencode" });
  expect(sourceBrand("openai-codex")).toEqual({ kind: "mark", key: "openai" });
});

test("Kiro CLI resolves to its official mark and display name for ACP and bare keys", () => {
  expect(engineBrand("acp:kiro")).toEqual({ kind: "harness", key: "kiro" });
  expect(engineBrand("kiro")).toEqual({ kind: "harness", key: "kiro" });
  expect(sourceBrand("acp:kiro")).toEqual({ kind: "harness", key: "kiro" });
  expect(sourceBrand("acp:kiro", "acp")).toEqual({ kind: "harness", key: "kiro" });
  expect(hasEngineMark("acp:kiro")).toBe(true);
  expect(hasEngineMark("kiro")).toBe(true);
  expect(providerName("acp:kiro")).toBe("Kiro CLI");
  expect(providerName("kiro")).toBe("Kiro CLI");
});

test("vendor display names format Google, DeepSeek, Moonshot, and Qwen instead of raw keys", () => {
  expect(providerName("google")).toBe("Google");
  expect(providerName("gemini")).toBe("Google");
  expect(providerName("deepseek")).toBe("DeepSeek");
  expect(providerName("moonshot")).toBe("Moonshot");
  expect(providerName("qwen")).toBe("Qwen");
  expect(providerName("opencode-go")).toBe("OpenCode Go");
  expect(providerName("opencode")).toBe("OpenCode");
});

test("every outside usage tool in the Tools tab resolves to a real brand mark", () => {
  expect(engineBrand("antigravity-acp")).toEqual({ kind: "mark", key: "antigravity" });
  for (const tool of ["claude", "codex", "opencode", "antigravity", "antigravity-acp", "devin", "codebuddy", "grok"]) {
    expect(hasEngineMark(tool)).toBe(true);
  }
});

test("an ACP task execution resolves its brand from the provider and keeps concrete runtimes and unknown ACP fallbacks", () => {
  expect(hasEngineMark("acp")).toBe(false);
  expect(executionBrand({ runtime: "acp", provider: "acp:doubao" })).toEqual({ kind: "harness", key: "doubao" });
  expect(hasExecutionMark({ runtime: "acp", provider: "acp:doubao" })).toBe(true);
  expect(executionBrand({ runtime: "acp", provider: "acp:kiro" })).toEqual({ kind: "harness", key: "kiro" });
  expect(hasExecutionMark({ runtime: "acp", provider: "acp:kiro" })).toBe(true);

  expect(executionBrand({ runtime: "claude", provider: "acp:doubao" })).toEqual({ kind: "mark", key: "claude" });
  expect(executionBrand({ runtime: "codex", provider: "openai" })).toEqual({ kind: "mark", key: "openai" });
  expect(hasExecutionMark({ runtime: "claude" })).toBe(true);
  expect(hasExecutionMark({ runtime: "codex" })).toBe(true);

  expect(hasExecutionMark({ runtime: "acp" })).toBe(false);
  expect(hasExecutionMark({ runtime: "acp", provider: "acp:unknown-agent" })).toBe(false);
  expect(executionBrand(null)).toEqual({ kind: "box" });
  expect(hasExecutionMark(null)).toBe(false);
  expect(hasExecutionMark(undefined)).toBe(false);
});
