import { expect, test } from "nsh/test";
import { openChinese as open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const URL = "https://cairn.test";
const KEY = encodeURIComponent(URL);

const SONNET = { provider: "antigravity", modelId: "claude-sonnet-5-5" };
const NEO = { provider: "antigravity", modelId: "gemini-pro-orchestrator-neon" };

function snapshot(threadModel: object | undefined) {
  return {
    teamId: "t1",
    teams: [{ id: "t1", name: "Demo" }],
    user: { id: "u1", name: "Alex Chen" },
    projects: [{ id: "p1", name: "offer" }],
    todos: [],
    machines: [
      {
        id: "m1",
        name: "Mac",
        online: true,
        capabilities: {
          accounts: {
            antigravity: { activeAccountId: "a1", accounts: [{ id: "a1", label: "a@cairn.test", state: "signed-in" }] },
          },
        },
      },
    ],
    chiefThreads: [
      { id: "c-main", projectId: null, title: "Main" },
      { id: "c-offer", projectId: "p1", title: "offer", ...(threadModel ? { conversationModel: threadModel } : {}) },
    ],
    coordinatorChief: {
      threadId: "c-main",
      chief: { conversationModel: { choice: null, next: NEO, projectDefault: NEO } },
    },
  };
}

async function startOffline(threadModel: object | undefined) {
  return open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 800,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: URL, token: "t", name: "test", source: "remote" }),
      [STORAGE_KEYS.CACHE_BOOTSTRAP_PREFIX + KEY]: JSON.stringify({ cacheKey: URL, data: snapshot(threadModel) }),
      [STORAGE_KEYS.ACTIVE_VIEW_PREFIX + KEY]: JSON.stringify({ cacheKey: URL, view: { kind: "project", projectId: "p1" } }),
    },
    network: { "GET *api/bootstrap*": { status: 503 } },
  });
}

test("the first picture of a project shows the model of its own conversation", async () => {
  const app = await startOffline({ choice: SONNET, next: SONNET, projectDefault: NEO });
  await app.waitFor("model-picker-trigger");
  const shown = () => app.texts().join(" ").toLowerCase();
  await app.waitUntil(() => shown().includes("sonnet"));
  expect(shown()).not.toContain("neon");
});

test("a snapshot that does not say the model shows no wrong one", async () => {
  const app = await startOffline(undefined);
  await app.waitFor("text:offer");
  expect(app.texts().join(" ").toLowerCase()).not.toContain("neon");
});
