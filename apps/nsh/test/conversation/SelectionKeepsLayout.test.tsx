import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const CODE = ["apps/nsh/src/lib/held-selection.ts", "WorkTrace.tsx", "pnpm build", "ConversationFind.tsx", "git status"];
const WORDS = `The change touches ${CODE[0]} and ${CODE[1]}, so run ${CODE[2]} first, then look at ${CODE[3]} once more, and finish with ${CODE[4]} before the branch goes to the queue for the next release of the client.`;
const MARKDOWN = CODE.reduce((text, code) => text.replace(code, `\`${code}\``), WORDS);
const OWN = "Please read the whole change once more and tell me which of these files the next release really needs, and why.";
const NEXT = "The paragraph after it stays where it is.";

test("marking a selection moves no character", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", baseBranch: "main" }],
          todos: [],
          machines: [{ id: "m1", name: "Mac mini", kind: "local", online: true, capabilities: {} }],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          coordinatorChief: { threadId: "c1" },
        },
      },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            { id: "u1", role: "user", content: OWN, createdAt: 3000 },
            { id: "a1", role: "assistant", content: `${MARKDOWN}\n\n${NEXT}`, createdAt: 4000 },
          ],
        },
      },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor(`text:${NEXT}`);
  await app.wait(500);
  const letters = () =>
    CODE.map((code) => {
      const { fontFamily, fontSize, fontWeight, letterSpacing, lineHeight } = app.spanStyle(`text:${code}`);
      return { fontFamily, fontSize, fontWeight, letterSpacing, lineHeight };
    });
  const places = () => [OWN, WORDS, NEXT].map((words) => app.layout(`text:${words}`));
  const before = { letters: letters(), places: places() };
  expect(before.places.every(Boolean)).toBe(true);
  for (const words of [WORDS, OWN]) {
    await app.drag(`text:${words}`, { x: -420, y: 60 });
    await app.waitFor("selection-comment-input");
    await app.wait(300);
    expect({ letters: letters(), places: places() }).toEqual(before);
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows("selection-comment-input"));
  }
});
