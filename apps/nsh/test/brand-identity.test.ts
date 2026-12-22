import { expect, test } from "nsh/test";
import { engineBrand, modelBrand, sourceBrand } from "../src/lib/brand-identity";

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
