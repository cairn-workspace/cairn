import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "en" },
  projects: [{ id: "p1", name: "cairn", icon: "cloud", color: "teal", baseBranch: "main" }],
  todos: [{ id: "t1", title: "Verify deploy logs", projectId: "p1", seqNum: 12, phase: "running" }],
  machines: [{ id: "m1", name: "studio-mini", hostname: "studio-mini", online: true }],
  skills: [
    { id: "s1", name: "diagnosing-bugs", description: "Diagnosis loop", enabled: true },
    { id: "s2", name: "deploy-check", description: "Checks deploy state", enabled: true },
  ],
  chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
  coordinatorChief: { threadId: "coord-1", chief: {} },
};

const INITIAL_MESSAGES = [
  { id: "m1", role: "user", content: "First earlier question", createdAt: 1766820000000 },
  { id: "m2", role: "assistant", content: "Earlier reply from coordinator.", createdAt: 1766820060000 },
  { id: "m3", role: "user", content: "Check the deploy log before merging", createdAt: 1766820120000 },
  { id: "m4", role: "assistant", content: "Looking into the deploy log now.", createdAt: 1766820180000 },
];

const openRecallApp = async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: INITIAL_MESSAGES } },
      "POST *api/conversations/*/messages": { status: 201, body: { id: "m5" } },
      "GET *api/teams/team-demo/drafts/*": { status: 200, body: { content: "", updatedAt: null } },
      "PUT *api/teams/team-demo/drafts/*": { status: 200, body: { content: "", updatedAt: 1 } },
      "GET *api/teams/*/mcp-connectors*": { status: 200, body: { connectors: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("composer-input");
  return app;
};

test("ArrowUp in an empty message box recalls the last sent message for editing", async () => {
  const app = await openRecallApp();
  expect(app.value("composer-input")).toBe("");
  await app.screenshot(`${SHOT_DIR}/01-empty-before-up.png`).catch(() => undefined);

  await app.keyboard.press("up");
  await app.waitUntil(() => app.value("composer-input") === "Check the deploy log before merging");
  await app.screenshot(`${SHOT_DIR}/02-recalled-after-up.png`).catch(() => undefined);

  await app.type("composer-input", " please");
  expect(app.value("composer-input")).toBe("Check the deploy log before merging please");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.value("composer-input") === "");

  await app.keyboard.press("up");
  await app.waitUntil(() => app.value("composer-input") === "Check the deploy log before merging please");
});

test("ArrowUp with text in the message box does not overwrite the draft", async () => {
  const app = await openRecallApp();
  await app.type("composer-input", "Draft in progress");
  expect(app.value("composer-input")).toBe("Draft in progress");

  await app.keyboard.press("up");
  expect(app.value("composer-input")).toBe("Draft in progress");
  await app.screenshot(`${SHOT_DIR}/03-nonempty-after-up.png`).catch(() => undefined);
});

test("ArrowUp with the suggestion list open keeps moving the selection", async () => {
  const app = await openRecallApp();
  await app.type("composer-input", "@");
  await app.waitFor("composer-suggestions");
  await app.screenshot(`${SHOT_DIR}/04-suggestions-before-up.png`).catch(() => undefined);

  await app.keyboard.press("down");
  await app.keyboard.press("up");
  expect(app.shows("composer-suggestions")).toBe(true);
  expect(app.value("composer-input")).toBe("@");
  await app.screenshot(`${SHOT_DIR}/05-suggestions-after-up.png`).catch(() => undefined);
});
