import { expect, test } from "nsh/test";
import { open } from "../open-app";

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com" },
  projects: [
    { id: "p1", name: "cairn", icon: "cloud", group: "Projects", baseBranch: "main" },
    { id: "p2", name: "offer", icon: "coffee", group: "Projects", baseBranch: "main" },
  ],
  todos: [
    {
      id: "t1",
      title: "Fix OAuth callback",
      projectId: "p1",
      section: "needs_input",
      phase: "waiting",
      seqNum: 6045,
      execution: { runtime: "codex", modelId: "gpt-5", provider: "codex" },
    },
  ],
  machines: [],
  chiefThreads: [
    { id: "coord-1", title: "Coordinator" },
    { id: "chief-p2", title: "offer", projectId: "p2" },
  ],
  coordinatorChief: { threadId: "coord-1", chief: {} },
};

test("cold-launch cairn://todo/<id> routes directly to the target task", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    urlScheme: "cairn://todo/t1",
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machine-enrollments": { status: 200, body: { enrollments: [] } },
    },
  });

  await app.waitFor("task-before-log-state");
  expect(app.shows("Fix OAuth callback")).toBe(true);
  expect(app.shows("task-state")).toBe(false);
  expect(app.shows("等你确认")).toBe(true);
});

test("runtime cairn:// chief, oauth-complete, oauth-error, and invalid links behave safely", async () => {
  let bootstrapHits = 0;
  let connectorHits = 0;
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": () => {
        bootstrapHits += 1;
        return { status: 200, body: BOOTSTRAP };
      },
      "GET *api/conversations/chief-p2*": {
        status: 200,
        body: {
          messages: [
            {
              id: "mp2",
              role: "assistant",
              content: "Project chief thread opened",
              createdAt: 1,
            },
          ],
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machine-enrollments": { status: 200, body: { enrollments: [] } },
      "GET *api/teams/team-demo/mcp-connectors": () => {
        connectorHits += 1;
        return { status: 200, body: { connectors: [] } };
      },
      "GET *api/teams/team-demo/github/connection": { status: 200, body: { connected: true } },
      "GET *api/teams/team-demo/composio*": { status: 200, body: { connected: false, accounts: [] } },
      "GET *data/composio/toolkits.json": { status: 200, body: [] },
    },
  });

  await app.waitFor("workspace-root");
  const beforeBootstrap = bootstrapHits;

  await app.openWithUrl("cairn://chief/chief-p2");
  await app.waitFor("Project chief thread opened");

  await app.openWithUrl("cairn://todo/../etc/passwd");
  expect(app.shows("Project chief thread opened")).toBe(true);

  await app.openWithUrl(
    "cairn://oauth/complete?status=connected&kind=mcp-connector&connector=conn-1",
  );
  await app.waitFor("MCP 服务 已连接");
  expect(bootstrapHits).toBeGreaterThan(beforeBootstrap);
  expect(connectorHits).toBeGreaterThan(0);

  await app.openWithUrl(
    "cairn://oauth/complete?status=error&kind=github-connection&reason=denied",
  );
  await app.waitFor("GitHub 没有连接成功：授权被取消或拒绝");
});

test("cairn://chief/<id> refreshes bootstrap when a newly created project chief is not cached yet", async () => {
  let bootCount = 0;
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": () => {
        bootCount += 1;
        if (bootCount === 1) return { status: 200, body: BOOTSTRAP };
        return {
          status: 200,
          body: {
            ...BOOTSTRAP,
            projects: [
              ...BOOTSTRAP.projects,
              { id: "p3", name: "fresh-proj", icon: "cloud", group: "Projects", baseBranch: "main" },
            ],
            chiefThreads: [
              ...BOOTSTRAP.chiefThreads,
              { id: "chief-p3", title: "fresh-proj", projectId: "p3" },
            ],
          },
        };
      },
      "GET *api/conversations/chief-p3*": {
        status: 200,
        body: {
          messages: [
            {
              id: "mp3",
              role: "assistant",
              content: "Fresh project chief loaded",
              createdAt: 2,
            },
          ],
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machine-enrollments": { status: 200, body: { enrollments: [] } },
    },
  });

  await app.waitFor("workspace-root");
  await app.openWithUrl("cairn://chief/chief-p3");
  await app.waitFor("Fresh project chief loaded");
});

test("cairn://machines/authorize refreshes pending enrollments and opens the requested sheet even after dismiss", async () => {
  let enrollmentHits = 0;
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machine-enrollments": () => {
        enrollmentHits += 1;
        if (enrollmentHits === 1) return { status: 200, body: { enrollments: [] } };
        return {
          status: 200,
          body: {
            enrollments: [
              {
                enrollId: "enr-1",
                name: "other-mac",
                code: "1111-2222",
                createdAt: 1,
                expiresAt: Date.now() + 600_000,
              },
              {
                enrollId: "enr-99",
                name: "new-mac",
                code: "9999-8888",
                createdAt: 2,
                expiresAt: Date.now() + 600_000,
              },
            ],
          },
        };
      },
    },
  });

  await app.waitFor("workspace-root");
  await app.openWithUrl("cairn://machines/authorize?enroll=enr-99");
  await app.waitFor("9999-8888");
  expect(app.shows("new-mac")).toBe(true);

  await app.press("machine-enrollment-later-btn");
  await app.waitFor("1111-2222");

  await app.openWithUrl("cairn://machines/authorize?enroll=enr-99");
  await app.waitFor("9999-8888");
});
