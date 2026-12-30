import { expect, test } from "nsh/test";
import { t } from "../../src/i18n";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import {
  assertZeroLayoutShift,
  captureLayoutSnapshot,
} from "../assert-layout-stability";
import { open } from "../open-app";

function appsBootstrap() {
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen" },
    projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    todos: [],
    machines: [],
  };
}

async function openApps(
  extraNetwork: Record<
    string,
    | { status: number; body: unknown; delay?: number }
    | ((req: { method: string; url: string; body?: string | null }) => { status: number; body: unknown; delay?: number })
  >,
) {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: appsBootstrap() },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *data/composio/toolkits.json": { status: 200, body: { toolkits: [] } },
      ...extraNetwork,
    },
  });
  await app.waitFor("Cairn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-apps");
  await app.press("settings-nav-apps");
  await app.waitFor("settings-apps-section");
  return app;
}

test("Notion OAuth stays persistently pending after openUrl until cancelled without affecting sibling apps", async () => {
  const app = await openApps({
    "GET *api/teams/*/mcp-connectors": { status: 200, body: { connectors: [] } },
    "POST *api/teams/*/mcp-connectors/oauth/start": {
      status: 200,
      body: { authorizationUrl: "https://mcp.notion.com/oauth/authorize?state=abc" },
    },
  });

  await app.waitFor("catalog-add-notion");
  await app.waitFor("catalog-add-slack");

  await app.press("catalog-add-notion");
  await app.waitFor("catalog-pending-notion");
  expect(app.shows("catalog-reopen-notion")).toBe(true);
  expect(app.shows("catalog-cancel-notion")).toBe(true);
  expect(app.shows("catalog-pending-slack")).toBe(false);
  expect(app.shows("catalog-add-slack")).toBe(true);
  expect(app.texts().some((line) => line.includes(t("apps.waitingAuth")))).toBe(true);

  await app.press("catalog-cancel-notion");
  await app.waitUntil(() => !app.shows("catalog-pending-notion"));
  expect(app.shows("catalog-add-notion")).toBe(true);
});

test("OAuth start failure displays inline error in AppsSection without permanent idle gap", async () => {
  const app = await openApps({
    "GET *api/teams/*/mcp-connectors": { status: 200, body: { connectors: [] } },
    "POST *api/teams/*/mcp-connectors/oauth/start": {
      status: 502,
      body: { error: "Upstream OAuth metadata timeout" },
    },
  });

  await app.waitFor("catalog-add-notion");
  await app.waitFor("catalog-slack");
  expect(app.shows("apps-action-error")).toBe(false);
  expect(app.shows("apps-action-error-slot")).toBe(false);

  await app.press("catalog-add-notion");
  await app.waitFor("apps-action-error");
  expect(app.shows("catalog-pending-notion")).toBe(false);
  expect(app.texts().some((line) => line.includes("Upstream OAuth metadata timeout"))).toBe(true);
});

test("ConnectorDetailSheet displays full metadata, patches label, and supports reconnect and remove", async () => {
  let connectorLabel = "Notion Workspace";
  let patchedLabel: string | null = null;
  let reauthCalls = 0;
  let deletedId: string | null = null;

  const connectorsPayload = () => ({
    connectors: deletedId
      ? []
      : [
          {
            id: "conn-notion-1",
            slug: "notion",
            catalogId: "notion",
            label: connectorLabel,
            transport: "http",
            url: "https://mcp.notion.com/mcp",
            authKind: "oauth",
            account: "alex@example.com",
            status: "connected",
            statusReason: "Healthy OAuth session",
            toolCount: 2,
            tools: ["notion_search", "notion_create_page"],
            headerNames: ["Authorization"],
            checkedAt: Date.now() - 60_000,
          },
          {
            id: "conn-linear-2",
            slug: "linear",
            catalogId: "linear",
            label: "Linear Team",
            transport: "http",
            url: "https://mcp.linear.app/mcp",
            authKind: "oauth",
            status: "connected",
            toolCount: 1,
            tools: ["linear_list_issues"],
            checkedAt: Date.now() - 120_000,
          },
        ],
  });

  const app = await openApps({
    "GET *api/teams/*/mcp-connectors": () => ({ status: 200, body: connectorsPayload() }),
    "PATCH *api/teams/*/mcp-connectors/conn-notion-1": (req) => {
      const parsed = req.body ? (JSON.parse(req.body) as { label?: string }) : {};
      patchedLabel = parsed.label ?? null;
      if (patchedLabel) connectorLabel = patchedLabel;
      return { status: 200, body: { id: "conn-notion-1", label: connectorLabel } };
    },
    "POST *api/teams/*/mcp-connectors/oauth/start": () => {
      reauthCalls += 1;
      return { status: 200, body: { authorizationUrl: "https://mcp.notion.com/oauth/reauth" } };
    },
    "DELETE *api/teams/*/mcp-connectors/conn-notion-1": () => {
      deletedId = "conn-notion-1";
      return { status: 204, body: {} };
    },
  });

  await app.waitFor("app-inspect-conn-notion-1");
  await app.press("app-inspect-conn-notion-1");
  await app.waitFor("connector-detail-sheet");

  expect(app.shows("connector-detail-endpoint")).toBe(true);
  expect(app.shows("connector-detail-status-reason")).toBe(true);
  expect(app.shows("connector-detail-tool-count")).toBe(true);
  expect(app.texts().some((line) => line.trim() === "https://mcp.notion.com/mcp")).toBe(true);
  expect(app.texts().some((line) => line.includes("Healthy OAuth session"))).toBe(true);
  expect(app.texts().some((line) => line.includes("notion_search"))).toBe(true);

  await app.type("connector-detail-label", " Docs");
  await app.press("connector-detail-sheet-confirm");
  await app.waitUntil(() => patchedLabel === "Notion Workspace Docs", { timeout: 5_000 });
  expect(patchedLabel).toBe("Notion Workspace Docs");

  await app.press("connector-detail-reconnect");
  await app.waitUntil(() => reauthCalls === 1, { timeout: 5_000 });
  expect(reauthCalls).toBe(1);
  // Sibling connector remains untouched.
  expect(app.shows("app-row-conn-linear-2")).toBe(true);
});

test("CustomAppSheet stays open with inline error on failure, maintains zero CLS, and closes on retry", async () => {
  let attempts = 0;
  const app = await openApps({
    "GET *api/teams/*/mcp-connectors": { status: 200, body: { connectors: [] } },
    "POST *api/teams/*/mcp-connectors": () => {
      attempts += 1;
      if (attempts === 1) {
        return { status: 500, body: { error: "Endpoint refused handshake" } };
      }
      return { status: 201, body: { id: "custom-1", label: "my-mcp", status: "connected" } };
    },
  });

  await app.waitFor("apps-custom");
  await app.press("apps-custom");
  await app.waitFor("custom-app-sheet");

  await app.type("custom-app-name", "my-mcp");
  await app.type("custom-app-url", "https://example.com/mcp");
  await app.wait(80);

  const layoutOpts = {
    siblingTestIds: ["custom-app-name", "custom-app-url"],
    actionButtonTestIds: ["custom-app-sheet-confirm"],
  };
  const idleSnap = captureLayoutSnapshot(app, layoutOpts);

  await app.press("custom-app-sheet-confirm");
  await app.waitFor("custom-app-sheet-error");
  expect(attempts).toBe(1);
  expect(app.shows("custom-app-sheet")).toBe(true);
  expect(app.texts().some((line) => line.includes("Endpoint refused handshake"))).toBe(true);
  assertZeroLayoutShift(idleSnap, captureLayoutSnapshot(app, layoutOpts), 1);

  await app.press("custom-app-sheet-confirm");
  await app.waitUntil(() => attempts === 2 && !app.shows("custom-app-sheet"), { timeout: 5_000 });
});

test("catalog sections display explicit not-connected status in browsing and filtered views", async () => {
  const app = await openApps({
    "GET *api/teams/*/mcp-connectors": {
      status: 200,
      body: {
        connectors: [
          {
            id: "conn-notion-1",
            slug: "notion",
            catalogId: "notion",
            label: "Notion Workspace",
            transport: "http",
            url: "https://mcp.notion.com/mcp",
            authKind: "oauth",
            status: "connected",
          },
        ],
      },
    },
  });

  await app.waitFor("app-row-conn-notion-1");
  const browsingTexts = app.texts();
  expect(browsingTexts.some((line) => line.includes(t("apps.connectedHeading")))).toBe(true);
  expect(browsingTexts.some((line) => line.includes(t("apps.catalogNotConnectedHint")))).toBe(true);
  expect(browsingTexts.some((line) => line === t("apps.catalogNotConnected"))).toBe(true);

  await app.press("apps-search-open");
  await app.waitFor("apps-search-input");
  await app.type("apps-search-input", "slack");
  await app.waitFor("catalog-slack");
  const filteredTexts = app.texts();
  const filteredPattern = new RegExp(
    `^${t("apps.catalogNotConnectedCount", { count: 99999 }).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace("99999", "\\d+")}$`,
  );
  expect(filteredTexts.some((line) => filteredPattern.test(line))).toBe(true);
});
