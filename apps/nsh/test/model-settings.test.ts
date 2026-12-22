import { expect, test } from "nsh/test";
import {
  isFavoriteModel,
  isModelUnavailable,
  pickFallbackAvailableModel,
  projectsWithModelOverride,
  toggleFavoriteModelList,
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
