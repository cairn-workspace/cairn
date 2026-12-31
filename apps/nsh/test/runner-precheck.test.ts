import { expect, test } from "nsh/test";
import { evaluateRunnerSwitchWarning, resolveActiveRunnerModel } from "../src/lib/runner-precheck";

test("warns when target machine is offline", () => {
  const warning = evaluateRunnerSwitchWarning({
    machine: { id: "m-off", name: "Mac Studio", online: false },
    activeModel: { provider: "claude", modelId: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
  });
  expect(warning).toEqual({
    kind: "offline",
    machineId: "m-off",
    machineName: "Mac Studio",
  });
});

test("warns when online runner lacks a signed-in account for the active provider vendor", () => {
  const warning = evaluateRunnerSwitchWarning({
    machine: {
      id: "m-linux",
      name: "Linux Build",
      online: true,
      capabilities: {
        accounts: {
          claude: { detected: true, accounts: [] },
          codex: { detected: true, accounts: [{ id: "acc-1", label: "Work" }] },
        },
      },
    },
    activeModel: { provider: "claude-code", modelId: "claude-opus-4-6", label: "Claude Opus 4.6" },
  });
  expect(warning).toEqual({
    kind: "missing-account",
    machineId: "m-linux",
    machineName: "Linux Build",
    vendor: "claude",
    vendorName: "Claude",
    provider: "claude-code",
    modelLabel: "Claude Opus 4.6",
  });
});

test("warns when online runner reports empty accounts inventory", () => {
  const warning = evaluateRunnerSwitchWarning({
    machine: {
      id: "m-empty",
      hostname: "worker-02.local",
      online: true,
      capabilities: { accounts: {} },
    },
    activeModel: { provider: "openai-codex", modelId: "gpt-5.4" },
  });
  expect(warning).toEqual({
    kind: "missing-account",
    machineId: "m-empty",
    machineName: "worker-02.local",
    vendor: "codex",
    vendorName: "Codex",
    provider: "openai-codex",
    modelLabel: "gpt-5.4",
  });
});

test("returns null when runner is online and has a signed-in account for the vendor", () => {
  const warning = evaluateRunnerSwitchWarning({
    machine: {
      id: "m-ok",
      name: "Mac mini",
      online: true,
      capabilities: {
        accounts: {
          claude: { detected: true, accounts: [{ id: "a1", label: "Pro" }] },
        },
      },
    },
    activeModel: { provider: "claude", modelId: "claude-sonnet-4-6" },
  });
  expect(warning).toBeNull();
});

test("returns null for non-account API providers or team-configured providers", () => {
  const machine = {
    id: "m-linux",
    name: "Linux Build",
    online: true,
    capabilities: { accounts: {} },
  };
  expect(
    evaluateRunnerSwitchWarning({
      machine,
      activeModel: { provider: "openrouter", modelId: "deepseek/deepseek-r1" },
    }),
  ).toBeNull();
  expect(
    evaluateRunnerSwitchWarning({
      machine,
      activeModel: { provider: "claude", modelId: "claude-sonnet-4-6" },
      configuredProviders: [{ id: "claude", providerId: "claude" }],
    }),
  ).toBeNull();
});

test("returns null when machine is online and has not reported capabilities.accounts", () => {
  expect(
    evaluateRunnerSwitchWarning({
      machine: { id: "m-min", name: "Studio", online: true },
      activeModel: { provider: "claude", modelId: "claude-sonnet-4-6" },
    }),
  ).toBeNull();
});

test("prefers project coordinator modelOverride over global selectedModel and bootstrap chief model", () => {
  expect(
    resolveActiveRunnerModel({
      project: {
        id: "p1",
        name: "cairn",
        modelOverrides: { coordinator: { provider: "codex", modelId: "gpt-5.4", label: "GPT-5.4" } },
      },
      selectedModel: { provider: "claude", modelId: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
      bootstrap: null,
    }),
  ).toEqual({ provider: "codex", modelId: "gpt-5.4", label: "GPT-5.4" });

  expect(
    resolveActiveRunnerModel({
      project: { id: "p1", name: "cairn" },
      selectedModel: null,
      bootstrap: {
        teamId: "t1",
        projects: [],
        todos: [],
        machines: [],
        chiefThreads: [],
        coordinatorChief: {
          threadId: "c1",
          chief: { conversationModel: { provider: "antigravity", modelId: "gemini-3-pro", label: "Gemini 3 Pro" } },
        },
      },
    }),
  ).toEqual({ provider: "antigravity", modelId: "gemini-3-pro", label: "Gemini 3 Pro" });
});
