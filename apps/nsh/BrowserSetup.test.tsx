import { expect, test } from "nsh/test";
import { formatOwnBrowserSetup, OWN_BROWSER_TOOL, type OwnBrowserSetup } from "../../packages/shared/src/protocol/own-browser";
import { open } from "./test/open-app";

const say = (id: string, role: string, content: string, at: number) => ({ id, role, content, createdAt: at });
const rec = (n: number, kind: string, payload: unknown) => ({ sessionId: "oar-c", runEpoch: 1, oarSeq: n, globalSeq: n, at: n * 1000, kind, payload });
const call = (n: number, id: string, result: string) => [
  rec(n, "tool", { tool: OWN_BROWSER_TOOL, callId: id, stage: "started", input: { commands: "goto https://example.com" } }),
  rec(n + 1, "tool", { callId: id, stage: "ended", result: "ok", content: result }),
];

async function start(records: unknown[], later: ReturnType<typeof say>[] = []) {
  const sent: string[] = [];
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo", user: { id: "u1", name: "Alex Chen" }, projects: [], todos: [], machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }], coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [say("u1", "user", "用我的浏览器看看账单", 500), say("a1", "assistant", "先连接浏览器。", 9000), ...later] } },
      "POST *api/conversations/*/messages": (request) => {
        sent.push((JSON.parse(request.body as string) as { content: string }).content);
        return { status: 200, body: {} };
      },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [{ id: "oar-c", parentChiefThreadId: "coord-1", status: "completed" }] } },
      "GET *api/oar/sessions/*/records*": { status: 200, body: { records, latestGlobalSeq: records.length, hasMore: false } },
      "GET *api/oar/sessions?*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("text:先连接浏览器。");
  return { app, sent };
}

const STEPS: { setup: OwnBrowserSetup; title: string; install: boolean }[] = [
  { setup: { state: "not-connected" }, title: "连接你的 Chrome", install: true },
  { setup: { state: "pairing", code: "123 456" }, title: "在 Browser MCP 扩展里点 Allow", install: false },
  { setup: { state: "paused" }, title: "Browser MCP 已暂停", install: false },
];

for (const { setup, title, install } of STEPS) {
  test(`a browser that is ${setup.state} says what to do next`, async () => {
    const { app } = await start(call(2, "a", formatOwnBrowserSetup(setup)));
    await app.waitFor("browser-setup");
    expect(app.shows(title)).toBe(true);
    expect(app.shows("browser-setup-install")).toBe(install);
    expect(app.shows("123 456")).toBe(setup.state === "pairing");
  });
}

test("continue tells the Coordinator to go on", async () => {
  const { app, sent } = await start(call(2, "a", formatOwnBrowserSetup({ state: "not-connected" })));
  await app.waitFor("browser-setup-continue");
  await app.press("browser-setup-continue");
  await app.waitUntil(() => sent.length > 0);
  expect(sent).toEqual(["继续"]);
  expect(app.shows("browser-setup")).toBe(false);
});

test("the guide goes away once the browser answered or the user replied", async () => {
  const stopped = call(2, "a", formatOwnBrowserSetup({ state: "not-connected" }));
  const worked = await start([...stopped, ...call(4, "b", "✓ goto")]);
  await worked.app.wait(200);
  expect(worked.app.shows("browser-setup")).toBe(false);
  const replied = await start(stopped, [say("u2", "user", "算了", 10_000)]);
  await replied.app.wait(200);
  expect(replied.app.shows("browser-setup")).toBe(false);
});
