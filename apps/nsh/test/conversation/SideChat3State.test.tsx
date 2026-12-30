import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

test("SideChatTab surfaces persistent InlineError on failure and recovers via Retry", async () => {
  let btwCalls = 0;
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "cairn" }],
          todos: [],
          prs: [],
          machines: [{ id: "m1", name: "Studio", kind: "local", online: true }],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
          skills: [],
        },
      },
      "GET *api/conversations/chief-1/messages*": { status: 200, body: { messages: [] } },
      "GET *api/teams/team-demo/usage/daily*": { status: 200, body: { days: [], machines: [] } },
      "POST *api/teams/*/chief/threads/*/btw": () => {
        btwCalls += 1;
        if (btwCalls === 1) {
          return {
            status: 200,
            body: {
              ok: true,
              question: "Initial side question?",
              answer: "Initial answer from side chat.",
              mode: "native",
              cacheSafe: true,
              toolsDisabled: true,
              persisted: false,
              runtime: "claude",
            },
          };
        }
        if (btwCalls === 2) {
          return { status: 503, body: { error: "Side chat temporarily unavailable" } };
        }
        return {
          status: 200,
          body: {
            ok: true,
            question: "Follow-up after retry?",
            answer: "Recovered answer after retry.",
            mode: "native",
            cacheSafe: true,
            toolsDisabled: true,
            persisted: false,
            runtime: "claude",
          },
        };
      },
    },
  });

  await app.waitFor("composer-input");
  await app.type("composer-input", "/side-chat Initial side question?");
  await app.press("composer-send-btn");
  await app.waitFor("side-chat-tab");
  await app.waitUntil(() => app.texts().join(" ").includes("Initial answer from side chat."));

  await app.type("side-chat-composer-input", "Follow-up after retry?");
  await app.press("side-chat-send-btn");
  await app.waitFor("side-chat-send-error");
  expect(app.shows("side-chat-send-error-retry")).toBe(true);
  expect(app.shows("side-chat-send-error-dismiss")).toBe(true);
  const captureDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await app.screenshot(`${captureDir}/01-side-chat-inline-error.png`).catch(() => undefined);
  if (process.env.NSH_RECORD_HOLD_MS) await new Promise((r) => setTimeout(r, Number(process.env.NSH_RECORD_HOLD_MS)));

  await app.press("side-chat-send-error-retry");
  await app.waitUntil(() => app.texts().join(" ").includes("Recovered answer after retry."));
  expect(app.shows("side-chat-send-error")).toBe(false);
  await app.screenshot(`${captureDir}/02-side-chat-retry-recovered.png`).catch(() => undefined);
});
