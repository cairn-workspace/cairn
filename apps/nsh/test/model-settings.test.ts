import { expect, test } from "nsh/test";
import {
  favoriteModelKey,
  isFavoriteModel,
  isModelUnavailable,
  mergeKeptFavoriteRows,
  pickFallbackAvailableModel,
  projectsWithModelOverride,
  reorderFavoriteModelList,
  resolveFavoriteModels,
  toggleFavoriteModelList,
  updateFavoriteModelMeta,
} from "../src/lib/model-settings";

test("toggles favorite model on and off while preserving existing favorites", () => {
  const initial = [{ provider: "anthropic", modelId: "claude-opus-4-6", thinkingLevel: "high" }];
  expect(isFavoriteModel(initial, "anthropic", "claude-opus-4-6")).toBe(true);
  expect(isFavoriteModel(initial, "openai", "gpt-5.4")).toBe(false);

  const added = toggleFavoriteModelList(initial, {
    provider: "openai",
    modelId: "gpt-5.4",
    thinkingLevel: null,
  });
  expect(added).toEqual([
    { provider: "anthropic", modelId: "claude-opus-4-6", thinkingLevel: "high" },
    { provider: "openai", modelId: "gpt-5.4", thinkingLevel: null },
  ]);

  const removed = toggleFavoriteModelList(added, {
    provider: "anthropic",
    modelId: "claude-opus-4-6",
  });
  expect(removed).toEqual([{ provider: "openai", modelId: "gpt-5.4", thinkingLevel: null }]);
});

test("filters active projects with coordinator model overrides", () => {
  const rows = projectsWithModelOverride([
    {
      id: "p1",
      name: "Cairn",
      modelOverrides: { coordinator: { provider: "openai", modelId: "gpt-5.4" } },
    },
    {
      id: "p2",
      name: "Archived",
      archivedAt: "2026-01-01T00:00:00Z",
      modelOverrides: { coordinator: { provider: "openai", modelId: "gpt-5.4" } },
    },
    {
      id: "p3",
      name: "Default Only",
      modelOverrides: { coordinator: null },
    },
  ]);
  expect(rows.map((r) => r.project.id)).toEqual(["p1"]);
  expect(rows[0]?.override.modelId).toBe("gpt-5.4");
});

test("detects unavailable or deprecated models and picks best runnable fallback", () => {
  const catalog = [
    {
      key: "favorites",
      label: "常用",
      vendor: "sparkles",
      runnable: true,
      models: [
        {
          id: "fav:openai:gpt-5.4",
          provider: "openai",
          modelId: "gpt-5.4",
          label: "GPT-5.4",
          runnable: true,
        },
      ],
    },
    {
      key: "anthropic",
      label: "Anthropic",
      vendor: "anthropic",
      runnable: true,
      models: [
        {
          id: "anthropic:claude-legacy",
          provider: "anthropic",
          modelId: "claude-legacy",
          label: "Claude Legacy",
          runnable: false,
        },
        {
          id: "anthropic:claude-sonnet-4-6",
          provider: "anthropic",
          modelId: "claude-sonnet-4-6",
          label: "Claude Sonnet 4.6",
          runnable: true,
        },
      ],
    },
    {
      key: "openai",
      label: "OpenAI",
      vendor: "openai",
      runnable: true,
      models: [
        {
          id: "openai:gpt-5.4",
          provider: "openai",
          modelId: "gpt-5.4",
          label: "GPT-5.4",
          runnable: true,
        },
      ],
    },
  ];

  expect(isModelUnavailable({ provider: "anthropic", modelId: "claude-legacy" }, catalog)).toBe(true);
  expect(isModelUnavailable({ provider: "anthropic", modelId: "removed-model" }, catalog)).toBe(true);
  expect(isModelUnavailable({ provider: "anthropic", modelId: "claude-sonnet-4-6" }, catalog)).toBe(false);
  expect(
    isModelUnavailable({ provider: "anthropic", modelId: "claude-sonnet-4-6" }, catalog, [
      { use: "coordinator", reason: "provider_offline" },
    ]),
  ).toBe(true);

  const preferredFavorite = pickFallbackAvailableModel(catalog, {
    provider: "anthropic",
    modelId: "claude-legacy",
  });
  expect(preferredFavorite?.modelId).toBe("gpt-5.4");

  const sameProviderFallback = pickFallbackAvailableModel(
    catalog.filter((g) => g.key !== "favorites"),
    { provider: "anthropic", modelId: "claude-legacy" },
  );
  expect(sameProviderFallback?.modelId).toBe("claude-sonnet-4-6");
});

test("toggling another favorite preserves existing models roleNote and serviceTier without tags", () => {
  const initial = [
    {
      provider: "anthropic",
      modelId: "claude-opus-4-6",
      thinkingLevel: "high",
      serviceTier: "fast",
      roleNote: "Complex architecture & planning",
      tags: ["planning", "coding"],
    },
  ];

  const added = toggleFavoriteModelList(initial, {
    provider: "openai",
    modelId: "gpt-5.4",
    thinkingLevel: null,
  });
  expect(added).toEqual([
    {
      provider: "anthropic",
      modelId: "claude-opus-4-6",
      thinkingLevel: "high",
      serviceTier: "fast",
      roleNote: "Complex architecture & planning",
    },
    { provider: "openai", modelId: "gpt-5.4", thinkingLevel: null },
  ]);

  const removed = toggleFavoriteModelList(added, {
    provider: "openai",
    modelId: "gpt-5.4",
  });
  expect(removed).toEqual([
    {
      provider: "anthropic",
      modelId: "claude-opus-4-6",
      thinkingLevel: "high",
      serviceTier: "fast",
      roleNote: "Complex architecture & planning",
    },
  ]);
});

test("updates favorite model roleNote without altering sibling entries", () => {
  const initial = [
    {
      provider: "anthropic",
      modelId: "claude-sonnet-4-6",
      thinkingLevel: "medium",
      roleNote: "Initial note",
    },
    {
      provider: "openai",
      modelId: "gpt-5.4",
      thinkingLevel: null,
      roleNote: "Keep untouched",
    },
  ];

  const updated = updateFavoriteModelMeta(
    initial,
    { provider: "anthropic", modelId: "claude-sonnet-4-6" },
    { roleNote: "  Deep review & debugging  " },
  );
  expect(updated).toEqual([
    {
      provider: "anthropic",
      modelId: "claude-sonnet-4-6",
      thinkingLevel: "medium",
      roleNote: "Deep review & debugging",
    },
    {
      provider: "openai",
      modelId: "gpt-5.4",
      thinkingLevel: null,
      roleNote: "Keep untouched",
    },
  ]);

  const cleared = updateFavoriteModelMeta(
    updated,
    { provider: "anthropic", modelId: "claude-sonnet-4-6" },
    { roleNote: "   " },
  );
  expect(cleared[0]).toEqual({
    provider: "anthropic",
    modelId: "claude-sonnet-4-6",
    thinkingLevel: "medium",
  });
  expect(cleared[1]?.roleNote).toBe("Keep untouched");
});

test("resolveFavoriteModels keeps all favorites in order and marks non-pickable entries unavailable", () => {
  const topModels = [
    { provider: "acp:doubao", modelId: "person-kimi-k3-2-flash", thinkingLevel: null, roleNote: "Fast daily edits" },
    { provider: "antigravity", modelId: "gemini-pro-orchestrator-neon", thinkingLevel: "high", roleNote: "Architecture" },
  ];
  const catalog = [
    {
      key: "acp:doubao",
      label: "豆包",
      vendor: "acp:doubao",
      runnable: false,
      models: [
        {
          id: "acp:doubao:person-kimi-k3-2-flash",
          provider: "acp:doubao",
          modelId: "person-kimi-k3-2-flash",
          label: "Kimi K3.2 Flash",
          runnable: false,
        },
      ],
    },
    {
      key: "antigravity",
      label: "Antigravity",
      vendor: "antigravity",
      runnable: true,
      models: [
        {
          id: "antigravity:gemini-pro-orchestrator-neon",
          provider: "antigravity",
          modelId: "gemini-pro-orchestrator-neon",
          label: "Orchestrator (Neon)",
          runnable: true,
          thinkingLevels: ["low", "medium", "high"],
        },
      ],
    },
  ];
  const pickable = catalog.filter((g) => g.runnable);

  const resolved = resolveFavoriteModels(topModels, catalog, pickable, (_p, id) => id);
  expect(resolved.map((m) => ({ key: m.key, label: m.label, available: m.available, roleNote: m.roleNote }))).toEqual([
    { key: "acp:doubao:person-kimi-k3-2-flash", label: "Kimi K3.2 Flash", available: false, roleNote: "Fast daily edits" },
    { key: "antigravity:gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", available: true, roleNote: "Architecture" },
  ]);
});

test("reorderFavoriteModelList moves entry and preserves metadata across siblings", () => {
  const initial = [
    { provider: "acp:doubao", modelId: "kimi", thinkingLevel: null, roleNote: "First" },
    { provider: "antigravity", modelId: "neon", thinkingLevel: "high", roleNote: "Second" },
    { provider: "anthropic", modelId: "sonnet", thinkingLevel: "medium", roleNote: "Third" },
  ];

  const reordered = reorderFavoriteModelList(
    initial,
    favoriteModelKey({ provider: "anthropic", modelId: "sonnet" }),
    favoriteModelKey({ provider: "acp:doubao", modelId: "kimi" }),
    "before",
  );
  expect(reordered.map((m) => m.modelId)).toEqual(["sonnet", "kimi", "neon"]);
  expect(reordered.map((m) => m.roleNote)).toEqual(["Third", "First", "Second"]);
});

test("mergeKeptFavoriteRows preserves unstarred row in place and appends newly starred models", () => {
  const rowA = {
    id: "fav:a:1",
    key: "a:1",
    provider: "a",
    modelId: "1",
    label: "A1",
    providerLabel: "A",
    thinkingLevel: null,
    roleNote: "Note A",
    available: true,
  };
  const rowB = {
    id: "fav:b:2",
    key: "b:2",
    provider: "b",
    modelId: "2",
    label: "B2",
    providerLabel: "B",
    thinkingLevel: null,
    roleNote: null,
    available: false,
  };
  const rowC = {
    id: "fav:c:3",
    key: "c:3",
    provider: "c",
    modelId: "3",
    label: "C3",
    providerLabel: "C",
    thinkingLevel: null,
    roleNote: null,
    available: true,
  };

  const merged = mergeKeptFavoriteRows([rowA, rowB], [rowB, rowC]);
  expect(merged.map((m) => ({ key: m.key, starred: m.starred }))).toEqual([
    { key: "a:1", starred: false },
    { key: "b:2", starred: true },
    { key: "c:3", starred: true },
  ]);
});
