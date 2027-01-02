import { expect, type OpenOptions, test } from "nsh/test";
import { STORAGE_KEYS } from "../src/lib/storage-keys";
import { assertZeroLayoutShift, captureLayoutSnapshot } from "./assert-layout-stability";
import { createRichTimelineFixture } from "./conversation/rich-timeline-fixture";
import { open } from "./open-app";

async function snap(app: { screenshot: (path: string) => Promise<unknown> }, name: string) {
  const dir =
    (typeof process !== "undefined" ? process.env?.CAIRN_SHOT_DIR?.trim() : "") ||
    (typeof process !== "undefined" ? process.env?.NSH_SHOT_DIR?.trim() : "") ||
    "dist/nsh-screenshots";
  await app.screenshot(`${dir}/${name}`).then(
    () => new Promise((r) => setTimeout(r, 400)),
    () => undefined,
  );
}

test("ConnectorCard renders waiting offer, error with zero layout shift, declined receipt, reopen, and connected receipt", async () => {
  let cardState: Record<string, unknown> = {
    kind: "request_connector",
    requestId: "connector-demo-1",
    status: "waiting",
    slug: "context7",
    name: "Context7",
    description: "Look up up-to-date library documentation for this task",
    logoUrl: null,
    askedFor: ["owner-1"],
  };
  let connectors: Array<Record<string, unknown>> = [];
  let failNextDecline = true;
  const fixture = createRichTimelineFixture();

  const network: OpenOptions["network"] = {
    "GET *api/bootstrap": () => ({
      status: 200,
      body: {
        teamId: "team-demo",
        user: { id: "u1", name: "Alex Chen" },
        projects: [{ id: "proj-1", name: "Cairn", path: "/tmp/cairn" }],
        todos: [],
        machines: [],
        chiefThreads: [{ id: "chief-1", projectId: null }],
        coordinatorChief: { threadId: "chief-1" },
        mcpConnectors: connectors,
      },
    }),
    "GET *mcp-connectors": () => ({
      status: 200,
      body: { connectors },
    }),
    "POST *mcp-connectors": () => {
      connectors = [
        {
          id: "conn-context7",
          slug: "context7",
          label: "Context7",
          catalogId: null,
          status: "connected",
          transport: "http",
          origin: "cairn",
          url: "https://mcp.context7.com/mcp",
          authKind: "none",
        },
      ];
      return { status: 200, body: connectors[0] };
    },
    "GET *conversations/chief-1/messages*": () => ({
      status: 200,
      body: {
        messages: [
          ...fixture.coordinatorMessages,
          { id: "owner-1", role: "user", content: "Check the latest React docs with Context7", createdAt: fixture.now + 1 },
          { id: "connector-demo-1", role: "assistant", content: JSON.stringify(cardState), createdAt: fixture.now + 2 },
        ],
      },
    }),
    "GET *oar/sessions*": () => ({
      status: 200,
      body: { sessions: [], records: [], hasMore: false },
    }),
    "POST *connector-requests": (req) => {
      const body = JSON.parse(String(req.body)) as { decision: string; connectorId?: string };
      if (body.decision === "cancel") {
        if (failNextDecline) {
          failNextDecline = false;
          return { status: 500, body: { error: "Temporary error" } };
        }
        cardState = { ...cardState, status: "declined", settledAt: 100 };
        return { status: 200, body: cardState };
      }
      cardState = {
        ...cardState,
        status: "connected",
        connected: { connectorId: body.connectorId ?? "conn-context7", label: "Context7" },
        settledAt: 200,
      };
      return { status: 200, body: cardState };
    },
  };

  const app = await open("../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network,
  });

  await app.waitFor("connector-card-connector-demo-1");
  await app.waitFor("connector-connect");
  await app.waitFor("connector-decline");
  await snap(app, "01-waiting.png");

  const beforeError = captureLayoutSnapshot(app, {
    siblingTestIds: ["connector-connect"],
    actionButtonTestIds: ["connector-decline"],
  });
  await app.press("connector-decline");
  await app.waitFor("connector-problem");
  const afterError = captureLayoutSnapshot(app, {
    siblingTestIds: ["connector-connect"],
    actionButtonTestIds: ["connector-decline"],
  });
  assertZeroLayoutShift(beforeError, afterError, 1);
  await snap(app, "02-error.png");

  await app.press("connector-decline");
  await app.waitFor("connector-receipt-connector-demo-1");
  await app.waitFor("connector-reopen");
  await snap(app, "03-declined.png");

  await app.press("connector-reopen");
  await app.waitFor("connector-connect");
  await snap(app, "04-reopened.png");

  await app.press("connector-connect");
  await app.waitFor("connector-receipt-connector-demo-1");
  expect(app.shows("connector-reopen")).toBe(false);
  await snap(app, "05-connected.png");
});

test("ConnectorCard handles GitHub missing permissions one-click open and in-place settlement with zero layout shift", async () => {
  const updateUrl =
    "https://github.com/organizations/acme-org/settings/installations/777/permissions/update";
  let cardState: Record<string, unknown> = {
    kind: "request_connector",
    requestId: "connector-perm-1",
    status: "waiting",
    reason: "permissions",
    slug: "github",
    name: "GitHub",
    description: "Read CI checks and pull request statuses for this repository",
    missingPermissions: ["actions:read", "checks:read"],
    actionUrl: updateUrl,
    logoUrl: null,
    askedFor: ["owner-perm-1"],
  };
  let confirms = 0;
  const fixture = createRichTimelineFixture();
  const shows = (text: string) => app.texts().some((line) => line.includes(text));

  const app = await open("../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": () => ({
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          githubLogin: "octocat",
          projects: [{ id: "proj-1", name: "Cairn", path: "/tmp/cairn" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
          mcpConnectors: [
            {
              id: "conn-github",
              slug: "github",
              label: "GitHub",
              catalogId: "github",
              status: "connected",
              transport: "http",
              origin: "cairn",
            },
          ],
        },
      }),
      "GET *mcp-connectors": () => ({ status: 200, body: { connectors: [] } }),
      "GET *conversations/chief-1/messages*": () => ({
        status: 200,
        body: {
          messages: [
            ...fixture.coordinatorMessages,
            { id: "owner-perm-1", role: "user", content: "Check why CI failed on PR #42", createdAt: fixture.now + 1 },
            { id: "connector-perm-1", role: "assistant", content: JSON.stringify(cardState), createdAt: fixture.now + 2 },
          ],
        },
      }),
      "GET *oar/sessions*": () => ({ status: 200, body: { sessions: [], records: [], hasMore: false } }),
      "POST *connector-requests": (req) => {
        const { decision } = JSON.parse(String(req.body)) as { decision: string };
        if (decision === "cancel") {
          cardState = { ...cardState, status: "declined" };
          return { status: 200, body: cardState };
        }
        confirms += 1;
        if (confirms === 1) {
          return { status: 409, body: { error: "not granted", missingPermissions: ["actions:read"] } };
        }
        if (confirms === 2) {
          return { status: 502, body: { error: "unreachable", code: "github_permission_check_failed" } };
        }
        cardState = {
          ...cardState,
          status: "connected",
          connected: { connectorId: "conn-github", label: "GitHub" },
        };
        return { status: 200, body: cardState };
      },
    },
  });

  await app.waitFor("connector-card-connector-perm-1");
  await app.waitFor("connector-missing-permissions");
  expect(shows("读取 Actions 运行结果、读取检查结果")).toBe(true);
  expect(shows("actions:read")).toBe(false);
  expect(shows("暂不更新")).toBe(true);
  await snap(app, "8977-01-permissions-waiting.png");

  const beforeOpen = captureLayoutSnapshot(app, {
    siblingTestIds: ["connector-missing-permissions"],
  });
  await app.press("connector-connect");
  expect(app.openedUrls()).toContain(updateUrl);
  const afterOpen = captureLayoutSnapshot(app, {
    siblingTestIds: ["connector-missing-permissions"],
  });
  assertZeroLayoutShift(beforeOpen, afterOpen, 1);
  await snap(app, "8977-02-permissions-opened.png");

  await app.press("connector-connect");
  await app.waitFor("connector-problem");
  expect(app.shows("connector-receipt-connector-perm-1")).toBe(false);
  expect(shows("GitHub 上还没有接受，仍缺少：读取 Actions 运行结果")).toBe(true);
  expect(shows("接受新权限")).toBe(true);
  await snap(app, "9143-01-still-missing.png");

  await app.press("connector-connect");
  await app.press("connector-connect");
  await app.waitUntil(() => shows("没能从 GitHub 查到权限"));
  await snap(app, "9143-02-check-failed.png");

  await app.press("connector-decline");
  await app.waitFor("connector-reopen");
  expect(shows("未更新 GitHub 权限")).toBe(true);
  expect(shows("更新权限")).toBe(true);
  await snap(app, "9143-03-declined.png");

  await app.press("connector-reopen");
  await app.waitUntil(() => {
    const button = app.layout("connector-connect");
    const composer = app.layout("composer-bar");
    return Boolean(button && composer && button.y + button.height <= composer.y);
  });
  await app.press("connector-connect");
  await app.press("connector-connect");
  await app.waitFor("connector-receipt-connector-perm-1");
  await snap(app, "8977-03-permissions-settled.png");
});
