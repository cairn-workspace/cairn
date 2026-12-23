import { expect, open, test } from "nsh/test";

test("a reply keeps its size and its lines when it stops being written", async () => {
  const app = await open("./test/reply-settle-entry.tsx", { platform: "macos", width: 700, height: 600 });
  for (let reply = 0; reply < 4; reply++) {
    await app.waitFor("reply");
    await app.waitUntil(() => app.layout("reply")!.height > 0);
    const live = app.layout("reply")!.height;
    await app.press("toggle");
    await app.waitUntil(() => !app.shows("live-reply"));
    expect(app.layout("reply")!.height).toBe(live);
    await app.press("toggle");
    await app.press("next");
  }
});
