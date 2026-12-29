import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "en" },
  projects: [{ id: "p1", name: "cairn", icon: "cloud", color: "teal", baseBranch: "main" }],
  todos: [],
  machines: [{ id: "m1", name: "studio-mini", hostname: "studio-mini", online: true }],
  skills: [],
  chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
  coordinatorChief: { threadId: "coord-1", chief: {} },
};

const INITIAL_MESSAGES = [
  { id: "m1", role: "user", content: "Ready to review the release?", createdAt: 1766820000000 },
  { id: "m2", role: "assistant", content: "Everything is green. How would you like to proceed?", createdAt: 1766820060000 },
  {
    id: "quick-replies-step1",
    role: "system",
    content: JSON.stringify({
      kind: "quick_replies",
      stepId: "step1",
      replies: ["Ship it now", "Check tests first"],
    }),
    createdAt: 1766820065000,
  },
];

const openSuggestedReplyApp = async () => {
  const sentBodies: Array<{ content?: string }> = [];
  const app = await open("./test/suggested-reply-attachments-entry.tsx", {
    platform: "macos",
    width: 960,
    height: 760,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: INITIAL_MESSAGES } },
      "POST *api/conversations/*/messages": (req: { body?: string | null }) => {
        const parsed = typeof req.body === "string" ? (JSON.parse(req.body) as { content?: string }) : {};
        sentBodies.push(parsed);
        return { status: 201, body: { id: `m-${sentBodies.length + 10}` } };
      },
      "GET *api/teams/team-demo/drafts/*": { status: 200, body: { content: "", updatedAt: null } },
      "PUT *api/teams/team-demo/drafts/*": { status: 200, body: { content: "", updatedAt: 1 } },
      "GET *api/teams/*/mcp-connectors*": { status: 200, body: { connectors: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("composer-input");
  await app.waitFor("quick-reply-1");
  return { app, sentBodies };
};

test("clicking a suggested reply keeps pending composer attachments intact and does not attach them", async () => {
  const { app, sentBodies } = await openSuggestedReplyApp();
  await app.press("seed-ready-attachment");
  await app.waitFor("pending-attachments");
  await app.screenshot(`${SHOT_DIR}/01-before-suggested-reply.png`).catch(() => undefined);

  await app.press("quick-reply-1");
  await app.waitUntil(() => sentBodies.length === 1);
  await app.screenshot(`${SHOT_DIR}/02-after-suggested-reply.png`).catch(() => undefined);

  expect(sentBodies[0]?.content).toBe("Ship it now");
  expect(app.shows("pending-attachments")).toBe(true);
});

test("non-composer send bypasses uploading attachments while composer send still attaches and clears them", async () => {
  const { app, sentBodies } = await openSuggestedReplyApp();
  await app.press("seed-uploading-attachment");
  await app.waitFor("pending-attachments");

  await app.press("send-reply-ui-action");
  await app.waitUntil(() => sentBodies.length === 1);
  expect(sentBodies[0]?.content).toBe("Reply UI action");
  expect(app.shows("pending-attachments")).toBe(true);

  await app.press("seed-ready-attachment");
  await app.waitFor("pending-attachments");
  await app.type("composer-input", "See attached spec");
  await app.keyboard.press("enter");
  await app.waitUntil(() => sentBodies.length === 2);

  expect(sentBodies[1]?.content).toBe("See attached spec\n\n[[attachment:att-1:design-mock.png]]");
  await app.waitUntil(() => !app.shows("pending-attachments"));
});
