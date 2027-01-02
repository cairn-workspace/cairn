import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import type { OarStreamRecord } from "../../src/api/types";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const HOST_URL = "https://cairn.test";
const HOST_KEY = encodeURIComponent(HOST_URL);
const SHOT_DIR = "dist/nsh-screenshots";

const SONNET = { provider: "antigravity", modelId: "claude-sonnet-5-5" };
const NEO = { provider: "antigravity", modelId: "gemini-pro-orchestrator-neon" };

const delayedJson = (body: unknown, delay: number): StubResponse => ({
  status: 200,
  headers: { "content-type": "application/json" },
  body: "",
  parts: [{ delay, body: JSON.stringify(body) }],
  open: false,
});

const sse = (): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
});

const BOOTSTRAP = {
  teamId: "team-demo",
  teams: [{ id: "team-demo", name: "Demo" }],
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "en" },
  projects: [
    { id: "p-alpha", name: "alpha-project", icon: "cloud", group: "Projects", baseBranch: "main" },
    { id: "p-beta", name: "beta-project", icon: "cloud", group: "Projects", baseBranch: "main" },
  ],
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
    { id: "c-alpha", projectId: "p-alpha", title: "alpha-project", conversationModel: { choice: SONNET, next: SONNET, projectDefault: NEO } },
    { id: "c-beta", projectId: "p-beta", title: "beta-project", conversationModel: { choice: NEO, next: NEO, projectDefault: NEO } },
  ],
  coordinatorChief: {
    threadId: "c-main",
    chief: { conversationModel: { choice: null, next: NEO, projectDefault: NEO } },
  },
};

const ALPHA_MESSAGES = [
  { id: "m-a1", role: "user", content: "Inspect alpha build", createdAt: "2027-01-01T10:00:00.000Z" },
  { id: "m-a2", role: "assistant", content: "Alpha build is green.", createdAt: "2027-01-01T10:00:12.000Z" },
];

const BETA_MESSAGES = [
  { id: "m-b1", role: "user", content: "Inspect beta deploy", createdAt: "2027-01-01T10:05:00.000Z" },
  { id: "m-b2", role: "assistant", content: "Beta deploy succeeded.", createdAt: "2027-01-01T10:05:08.000Z" },
];

const ALPHA_STEPS: OarStreamRecord[] = [
  {
    sessionId: "oar-alpha-1",
    runEpoch: 1,
    oarSeq: 1,
    globalSeq: 1,
    at: Date.parse("2027-01-01T10:00:01.000Z"),
    kind: "user",
    payload: { text: "Inspect alpha build" },
  },
  {
    sessionId: "oar-alpha-1",
    runEpoch: 1,
    oarSeq: 2,
    globalSeq: 2,
    at: Date.parse("2027-01-01T10:00:03.000Z"),
    kind: "tool_start",
    payload: { callId: "call-a1", tool: "read_file", args: { path: "alpha/package.json" } },
  },
  {
    sessionId: "oar-alpha-1",
    runEpoch: 1,
    oarSeq: 3,
    globalSeq: 3,
    at: Date.parse("2027-01-01T10:00:09.000Z"),
    kind: "tool_end",
    payload: { callId: "call-a1", tool: "read_file", ok: true, output: "ok" },
  },
  {
    sessionId: "oar-alpha-1",
    runEpoch: 1,
    oarSeq: 4,
    globalSeq: 4,
    at: Date.parse("2027-01-01T10:00:11.000Z"),
    kind: "assistant",
    payload: { text: "Alpha build is green." },
  },
];

type Route = StubResponse | ((req: StubRequest) => StubResponse);

test("switching chats changes header, messages, and steps together without leaking old messages", async () => {
  let alphaMessageFetches = 0;
  let alphaStepFetches = 0;

  const network: Record<string, Route> = {
    "GET *api/bootstrap*": { status: 200, body: BOOTSTRAP },
    "GET *api/conversations/c-alpha/messages*": () => {
      alphaMessageFetches += 1;
      if (alphaMessageFetches === 1) {
        return { status: 200, body: { messages: ALPHA_MESSAGES, activeRun: null } };
      }
      return delayedJson({ messages: ALPHA_MESSAGES, activeRun: null }, 1500);
    },
    "GET *api/conversations/c-beta/messages*": () =>
      delayedJson({ messages: BETA_MESSAGES, activeRun: null }, 1200),
    "GET *api/oar/sessions*parentChiefThreadId=c-alpha*": () => {
      alphaStepFetches += 1;
      const body = { sessions: [{ id: "oar-alpha-1", parentChiefThreadId: "c-alpha" }] };
      return alphaStepFetches === 1 ? { status: 200, body } : delayedJson(body, 1500);
    },
    "GET *api/oar/sessions*parentChiefThreadId=c-beta*": () =>
      delayedJson({ sessions: [] }, 1200),
    "GET *api/oar/sessions/oar-alpha-1/records*": () => {
      const body = { records: ALPHA_STEPS, summary: {}, latestGlobalSeq: 4 };
      return alphaStepFetches === 1 ? { status: 200, body } : delayedJson(body, 1500);
    },
    "GET *api/oar/sessions/*/events*": sse(),
    "GET *api/teams/*/events*": sse(),
    "GET *api/teams/*/threads/*/status*": { status: 200, body: { conversationModel: { choice: SONNET, next: SONNET }, context: null } },
  };

  const app = await open("../../App.tsx", {
    platform: "macos",
    localeSettings: { languages: ["en-US"] },
    width: 1280,
    height: 800,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: HOST_URL, token: "t", name: "test", source: "remote" }),
      [STORAGE_KEYS.ACTIVE_VIEW_PREFIX + HOST_KEY]: JSON.stringify({
        cacheKey: HOST_URL,
        view: { kind: "project", projectId: "p-alpha" },
      }),
    },
    network,
  });

  await app.waitFor("text:Alpha build is green.");
  await app.waitUntil(() => app.texts().some((line) => line.includes("Worked for")));
  await app.screenshot(`${SHOT_DIR}/01-alpha-initial.png`);

  await app.click("project-open-p-beta");
  const textsRightAfterSwitchToBeta = app.texts().join("\n");
  expect(textsRightAfterSwitchToBeta).not.toContain("Alpha build is green.");
  expect(textsRightAfterSwitchToBeta).not.toContain("Inspect alpha build");
  expect(textsRightAfterSwitchToBeta).not.toContain("Worked for");
  await app.screenshot(`${SHOT_DIR}/02-beta-first-open-loading.png`);

  await app.waitFor("text:Beta deploy succeeded.");
  await app.screenshot(`${SHOT_DIR}/03-beta-loaded.png`);

  await app.click("project-open-p-alpha");
  const textsRightAfterReturnToAlpha = app.texts().join("\n");
  expect(textsRightAfterReturnToAlpha).toContain("Alpha build is green.");
  expect(textsRightAfterReturnToAlpha).toContain("Worked for");
  expect(textsRightAfterReturnToAlpha).not.toContain("Beta deploy succeeded.");
  await app.screenshot(`${SHOT_DIR}/04-alpha-instant-restore.png`);
});
