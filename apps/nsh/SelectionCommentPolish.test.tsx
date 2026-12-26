import { expect, test } from "nsh/test";
import { open } from "./test/open-app";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

const REPLY_TEXT =
  "这是一段可以被选中的助手回复文字，它写得足够长，会一直排到这一行的中间，好让拖动从文字上开始而不是空白处";

test("SelectionCommentOverlay uses shared composer pill, expands on multiline, and closes on Escape", async () => {
  const sent: Array<{ content?: string }> = [];
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "Cairn", icon: "code", color: "teal" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          coordinatorChief: { threadId: "c1" },
          providers: { providers: [] },
          models: { groups: [] },
        },
      },
      "GET *api/conversations/*": {
        status: 200,
        body: { messages: [{ id: "a1", role: "assistant", content: REPLY_TEXT }] },
      },
      "POST *api/conversations/*/messages": (req) => {
        sent.push(JSON.parse(String(req.body)));
        return { status: 201, body: {} };
      },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
    },
  });

  await app.waitFor(`text:${REPLY_TEXT}`);
  await app.drag(`text:${REPLY_TEXT}`, { x: 80 });
  await app.waitFor("selection-comment-input");
  const pillHeight = app.layout("selection-comment")!.height;
  expect(pillHeight).toBe(46);

  await app.keyboard.press("h");
  await app.keyboard.press("i");
  expect(app.value("selection-comment-input")).toBe("hi");
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await app.wait(150);
  await app.screenshot(`${shotDir}/01-selection-comment-pill.png`).catch(() => undefined);

  await app.keyboard.press("shift+enter");
  await app.keyboard.press("2");
  await app.waitUntil(() => (app.layout("selection-comment")?.height ?? 0) > 46);
  expect(app.layout("selection-comment")!.height).toBeGreaterThan(46);
  await app.wait(150);
  await app.screenshot(`${shotDir}/02-selection-comment-multiline.png`).catch(() => undefined);

  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("selection-comment"));
  expect(sent.length).toBe(0);
});
