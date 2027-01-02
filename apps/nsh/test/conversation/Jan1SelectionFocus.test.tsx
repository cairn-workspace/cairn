import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const REPLY_TEXT = "这是一段可以被选中的助手回复文字，它写得足够长，会一直排到这一行的中间，好让拖动从文字上开始而不是空白处";

test("selected text opens a focused composer that accepts typing immediately", async () => {
  const app = await open("../jan1-selection-entry.tsx", {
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
            { id: "u0", role: "user", content: "上面留一点空间。" },
            { id: "a0", role: "assistant", content: "更早的回复，用来把下面的回复顶到合适的位置。\n\n第二段上下文。" },
            { id: "u1", role: "user", content: "下面这个回复要划词。" },
            { id: "a1", role: "assistant", content: REPLY_TEXT },
          ],
        },
      },
      "POST *api/conversations/*/messages": { status: 201, body: {} },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
    },
  });

  await app.waitFor(`text:${REPLY_TEXT}`);
  await app.waitFor("selection-comment-input", { timeout: 6000 });
  await app.wait(300);
  expect(app.value("selection-comment-input") ?? "").toBe("");
  await app.keyboard.press("q");
  await app.wait(250);
  expect(app.value("selection-comment-input") ?? "").toBe("q");
  await app.screenshot("dist/nsh-screenshots/jan1-06-selection-focus-typed.png").catch(() => undefined);
});
