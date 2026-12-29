import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { pendingAttachments, submitMessage } from "./src/store/app-store";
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
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: INITIAL_MESSAGES } },
      "POST *api/conversations/*/messages": (req: { body?: string }) => {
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
  pendingAttachments.set([
    {
      id: "att-1",
      fileName: "design-mock.png",
      mimeType: "image/png",
      sizeBytes: 42000,
      token: "[[attachment:att-1:design-mock.png]]",
      uploading: false,
    },
  ]);

  await app.waitUntil(() => pendingAttachments().length === 1);
  await app.screenshot(`${SHOT_DIR}/01-before-suggested-reply.png`).catch(() => undefined);

  await app.press("quick-reply-1");
  await app.waitUntil(() => sentBodies.length === 1);
  await app.screenshot(`${SHOT_DIR}/02-after-suggested-reply.png`).catch(() => undefined);

  expect(sentBodies[0]?.content).toBe("Ship it now");
  expect(pendingAttachments()).toHaveLength(1);
  expect(pendingAttachments()[0]?.fileName).toBe("design-mock.png");
});

test("non-composer submitMessage bypasses uploading composer attachments while composer submit still attaches and clears them", async () => {
  const { sentBodies } = await openSuggestedReplyApp();
  pendingAttachments.set([
    {
      id: "att-uploading",
      fileName: "spec.pdf",
      mimeType: "application/pdf",
      sizeBytes: 12000,
      uploading: true,
    },
  ]);

  const nonComposerOk = await submitMessage("Reply UI action", undefined, undefined, {
    includeComposerAttachments: false,
  });
  expect(nonComposerOk).toBe(true);
  expect(sentBodies[0]?.content).toBe("Reply UI action");
  expect(pendingAttachments()).toHaveLength(1);

  pendingAttachments.set([
    {
      id: "att-ready",
      fileName: "spec.pdf",
      mimeType: "application/pdf",
      sizeBytes: 12000,
      token: "[[attachment:att-ready:spec.pdf]]",
      uploading: false,
    },
  ]);

  const composerOk = await submitMessage("See attached spec");
  expect(composerOk).toBe(true);
  expect(sentBodies[1]?.content).toBe("See attached spec\n\n[[attachment:att-ready:spec.pdf]]");
  expect(pendingAttachments()).toHaveLength(0);
});
