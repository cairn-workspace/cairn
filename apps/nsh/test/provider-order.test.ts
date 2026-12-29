import { expect, test } from "nsh/test";
import { providerOrderBodySchema } from "../../../packages/shared/src/models/provider-order";
import { connectedAccountsOnHosts } from "../src/lib/accounts";
import {
  buildProviderOrderPayload,
  canonicalProviderOrderKey,
  sortByProviderOrder,
} from "../src/lib/provider-order";

test("connectedAccountsOnHosts excludes unimported detected-only CLI slots", () => {
  const hosts = [
    {
      id: "m1",
      name: "MacBook",
      online: true,
      capabilities: {
        accounts: {
          claude: { accounts: [], detected: { identity: "detected@example.com" } },
          codex: {
            accounts: [{ id: "x1", identity: "connected@example.com", state: "signed-in" }],
          },
        },
      },
    },
  ];
  expect(connectedAccountsOnHosts(hosts, "claude")).toEqual([]);
  expect(connectedAccountsOnHosts(hosts, "codex").map((h) => h.host.id)).toEqual(["m1"]);
});

test("buildProviderOrderPayload produces canonical prefixed keys accepted by providerOrderBodySchema", () => {
  const configured = [
    { id: "prov-ds", providerId: "deepseek", label: "DeepSeek" },
  ];
  const payload = buildProviderOrderPayload(
    [
      { key: "codex", vendor: "codex" },
      { key: "claude", vendor: "claude" },
      { key: "deepseek", vendor: null },
      { key: "anthropic", vendor: null },
      { key: "acp:doubao", vendor: "doubao" },
    ],
    configured,
  );
  expect(payload).toEqual([
    "subscription:codex",
    "subscription:claude",
    "provider:prov-ds",
    "provider:anthropic",
    "subscription:doubao",
  ]);
  expect(providerOrderBodySchema.safeParse({ order: payload }).success).toBe(true);
  expect(canonicalProviderOrderKey({ key: "my custom", vendor: null })).toBe("provider:my-custom");
  expect(providerOrderBodySchema.safeParse({ order: ["provider:my-custom"] }).success).toBe(true);
});

test("sortByProviderOrder reads both canonical prefixed keys and legacy bare keys", () => {
  const configured = [{ id: "prov-ds", providerId: "deepseek", label: "DeepSeek" }];
  const items = [
    { key: "claude", vendor: "claude" },
    { key: "codex", vendor: "codex" },
    { key: "deepseek", vendor: null },
  ];

  const byCanonical = sortByProviderOrder(
    items,
    (item) => item,
    ["provider:prov-ds", "subscription:codex", "subscription:claude"],
    configured,
  );
  expect(byCanonical.map((i) => i.key)).toEqual(["deepseek", "codex", "claude"]);

  const byLegacyBare = sortByProviderOrder(
    items,
    (item) => item,
    ["codex", "deepseek", "claude"],
    configured,
  );
  expect(byLegacyBare.map((i) => i.key)).toEqual(["codex", "deepseek", "claude"]);
});
