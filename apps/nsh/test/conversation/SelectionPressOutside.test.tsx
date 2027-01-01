import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
const EARLY = "text:更早的回复，用来把下面的回复顶到合适的位置。";
const REPLY_TEXT = "这是一段可以被选中的助手回复文字，它写得足够长，会一直排到这一行的中间，好让拖动从文字上开始而不是空白处";
const LATE = `text:${REPLY_TEXT}`;
test("a press outside closes the reply box, and every new selection opens it with the keyboard", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos", width: 1200, height: 820, colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": { status: 200, body: { teamId: "team-demo", user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "Cairn", icon: "code", color: "teal" }], todos: [], machines: [],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }], coordinatorChief: { threadId: "c1" }, providers: { providers: [] }, models: { groups: [] } } },
      "GET *api/conversations/*": { status: 200, body: { messages: [
            { id: "u0", role: "user", content: "上面留一点空间。" },
            { id: "a0", role: "assistant", content: "更早的回复，用来把下面的回复顶到合适的位置。\n\n第二段上下文。" },
            { id: "u1", role: "user", content: "下面这个回复要划词。" },
            { id: "a1", role: "assistant", content: REPLY_TEXT } ] } },
      "POST *api/conversations/*/messages": { status: 201, body: {} },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
    },
  });
  const box = "selection-comment-input";
  await app.waitFor(LATE);
  await app.wait(400);

  await app.drag(EARLY, { x: -250 });
  await app.waitUntil(() => app.shows(box));
  await app.wait(300);
  await app.keyboard.press("a");
  await app.waitUntil(() => app.value(box) === "a");

  await app.drag(LATE, { x: -300 });
  await app.wait(700);
  await app.keyboard.press("b");
  await app.wait(300);
  expect(app.value(box)).toBe("b");

  await app.press("composer-input");
  await app.wait(500);
  expect(app.shows(box)).toBe(false);

  // The same words again bring back what was already written for them.
  await app.drag(LATE, { x: -300 });
  await app.waitUntil(() => app.shows(box));
  await app.wait(300);
  expect(app.value(box)).toBe("b");
  await app.keyboard.press("Escape");
  await app.waitUntil(() => !app.shows(box));
});
