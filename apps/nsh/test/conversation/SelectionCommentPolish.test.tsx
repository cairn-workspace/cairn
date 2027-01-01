import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const REPLY_TEXT =
  "这是一段可以被选中的助手回复文字，它写得足够长，会一直排到这一行的中间，好让拖动从文字上开始而不是空白处";

test("SelectionCommentOverlay uses shared composer pill, expands on multiline, and closes on Escape", async () => {
  const sent: Array<{ content?: string }> = [];
  const app = await open("../../App.tsx", {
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
        body: {
          messages: [
            { id: "u0", role: "user", content: "First question to leave headroom above the quoted reply." },
            {
              id: "a0",
              role: "assistant",
              content:
                "Earlier assistant reply spanning a couple of lines so the second reply sits comfortably below the top edge of the viewport.\n\nSecond paragraph of earlier context for vertical clearance.",
            },
            { id: "u1", role: "user", content: "Follow-up prompt before the reply under test." },
            { id: "a1", role: "assistant", content: REPLY_TEXT },
          ],
        },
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
  const pill = app.layout("selection-comment")!;
  const singleSend = app.layout("selection-comment-send")!;
  expect(app.shows("selection-comment-close")).toBe(false);
  expect(Math.round(pill.height)).toBe(38);
  expect(Math.round(singleSend.width)).toBe(28);
  expect(Math.round(singleSend.height)).toBe(28);
  expect(Math.abs(singleSend.y - pill.y - 5)).toBeLessThanOrEqual(1);
  expect(Math.abs(pill.x + pill.width - (singleSend.x + singleSend.width) - 5)).toBeLessThanOrEqual(1);

  await app.keyboard.press("x");
  expect(app.value("selection-comment-input")).toBe("x");
  await app.keyboard.press("backspace");
  await app.type("selection-comment-input", "hi");
  expect(app.value("selection-comment-input")).toBe("hi");
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await app.wait(150);
  await app.screenshot(`${shotDir}/01-selection-comment-single-38px.png`).catch(() => undefined);

  await app.keyboard.press("shift+enter");
  await app.keyboard.press("2");
  await app.keyboard.press("shift+enter");
  await app.keyboard.press("3");
  await app.waitUntil(() => (app.layout("selection-comment")?.height ?? 0) > 60);
  const multi = app.layout("selection-comment")!;
  const multiSend = app.layout("selection-comment-send")!;
  expect(multi.height).toBeGreaterThan(60);
  expect(multi.height).toBeLessThan(96);
  expect(multi.y).toBeLessThan(pill.y);
  expect(Math.abs(multi.y + multi.height - (pill.y + pill.height))).toBeLessThanOrEqual(2);
  expect(Math.abs(multiSend.y + multiSend.height - (singleSend.y + singleSend.height))).toBeLessThanOrEqual(3);
  await app.wait(150);
  await app.screenshot(`${shotDir}/02-selection-comment-multiline-upward.png`).catch(() => undefined);

  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("selection-comment"));
  expect(sent.length).toBe(0);
});
