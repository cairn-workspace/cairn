import { expect, type StubResponse, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";

const sse = (): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
});

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
  projects: [
    { id: "p1", name: "cairn", icon: "cloud", color: "teal", baseBranch: "main" },
    { id: "p2", name: "other", icon: "folder", color: "slate", baseBranch: "main" },
  ],
  machines: [{ id: "m1", name: "Mac mini", online: true, capabilities: { osPlatform: "darwin" } }],
  todos: [
    {
      id: "t1",
      title: "页面排版重排与内容清理",
      projectId: "p1",
      section: "working",
      phase: "building",
      seqNum: 12,
      oarSessionId: "oar-t1",
      execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" },
    },
  ],
  chiefThreads: [
    { id: "coord-1", projectId: null, title: "Coordinator", pending: [] },
    { id: "chief-p1", projectId: "p1", title: "cairn", pending: [] },
    { id: "chief-p2", projectId: "p2", title: "other", pending: [] },
  ],
  coordinatorChief: { threadId: "coord-1", chief: {} },
};

function createDraftMock(opts: {
  initial?: Record<string, { content: string; updatedAt: number | null }>;
  putDelayFor?: (scope: string, content: string, callIndex: number) => number;
  getDelayFor?: (scope: string, callIndex: number) => number;
}) {
  const store = new Map(Object.entries(opts.initial ?? {}));
  let tick = 100;
  let putIndex = 0;
  let getIndex = 0;
  const puts: Array<{ scope: string; content: string }> = [];
  const gets: Array<{ scope: string; served: string }> = [];
  const scopeOf = (url: string) => url.split("/drafts/")[1]?.split("?")[0] ?? "";
  return {
    store,
    puts,
    gets,
    routes: {
      "GET *api/teams/team-demo/drafts/*": (req: { url: string }) => {
        const scope = scopeOf(req.url);
        const snap = store.get(scope) ?? { content: "", updatedAt: null };
        getIndex += 1;
        gets.push({ scope, served: snap.content });
        const delay = opts.getDelayFor?.(scope, getIndex) ?? 0;
        return { status: 200, delay, body: snap };
      },
      "PUT *api/teams/team-demo/drafts/*": (req: { url: string; body?: string }) => {
        const scope = scopeOf(req.url);
        const parsed = JSON.parse(req.body ?? "{}") as { content?: string };
        const content = parsed.content ?? "";
        putIndex += 1;
        puts.push({ scope, content });
        const delay = opts.putDelayFor?.(scope, content, putIndex) ?? 0;
        if (content === "") {
          store.delete(scope);
          return { status: 200, delay, body: { content: "", updatedAt: null } };
        }
        tick += 1;
        const snap = { content, updatedAt: tick };
        store.set(scope, snap);
        return { status: 200, delay, body: snap };
      },
    },
  };
}

async function typeOrderedList(app: Awaited<ReturnType<typeof open>>) {
  await app.type("composer-input", "还有提交反馈的问题：");
  await app.keyboard.press("shift+enter");
  await app.keyboard.press("shift+enter");
  await app.type("composer-input", "1. 界面要精简一点，不该有的文字就不要有。");
  await app.keyboard.press("shift+enter");
  await app.type("composer-input", "提交反馈时肯定要添加附件，附带最新日志是肯定要的。");
  await app.keyboard.press("shift+enter");
  await app.type("composer-input", "按下 Command + Return 时，应该先预览，用户觉得没问题再提交。");
  await app.keyboard.press("shift+enter");
  await app.type("composer-input", "添加附件直接弄个加号就行了，没必要这样");
}

test("sending ordered list in project view with warm StageCoordinatorPortal clears composer and does not bounce back", async () => {
  const draftMock = createDraftMock({
    initial: {
      "chief:p2": { content: "Sibling project draft untouched", updatedAt: 42 },
    },
    putDelayFor: (_scope, content) => (content.length > 0 ? 120 : 0),
  });
  const sentMessages: Array<{ id: string; role: string; content: string; createdAt: number }> = [];
  let msgSeq = 0;

  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*/stream*": sse(),
      "GET *api/conversations/chief-p1/messages*": () => ({ status: 200, body: { messages: sentMessages } }),
      "GET *api/conversations/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-t1*": {
        status: 200,
        body: { session: { id: "oar-t1", runtime: "claude", status: "running", queuedInputs: [] } },
      },
      "GET *api/oar/sessions/oar-t1/records*": { status: 200, body: { records: [] } },
      "GET *api/todos/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "POST *api/conversations/*/messages": (req: { body?: string }) => {
        const parsed = JSON.parse(req.body ?? "{}") as { content?: string };
        const content = String(parsed.content ?? "");
        msgSeq += 1;
        const msg = {
          id: `u-msg-${msgSeq}`,
          role: "user",
          content,
          createdAt: Date.now(),
        };
        sentMessages.push(msg);
        return {
          status: 201,
          // Realistic >500ms server round-trip so DM1's 500ms debounce fires while send is in flight.
          delay: 650,
          body: {
            id: msg.id,
            message: msg,
            thread: {
              id: "chief-p1",
              projectId: "p1",
              pending: [{ messageId: msg.id, state: "queued" }],
            },
          },
        };
      },
      ...draftMock.routes,
    } as never,
  });

  await app.waitFor("composer-input");
  await app.press("project-open-p1");
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("right-panel");
  // Wait for StageCoordinatorPortal idle warm-mount (>150ms after right panel settles).
  await app.wait(350);

  // Scenario A: Type Markdown ordered list, wait 50ms (<500ms), press Enter immediately.
  // While the 650ms POST is in flight, DM1's 500ms debounce must NOT fire PUT W after send,
  // and patchChiefThreadPending updating bootstrapData must NOT fire a redundant GET /drafts/chief:p1.
  await typeOrderedList(app);
  await app.waitUntil(() => (app.value("composer-input") ?? "").includes("界面要精简一点"));
  await app.waitUntil(() => (app.layout("composer-bar")?.height ?? 0) > 60);
  await captureStep(app, "01-before-send-list", { label: "发送前：有序列表在输入框中", settleFrames: 2 });

  await app.wait(50);
  const putMarkA = draftMock.puts.length;
  const getMarkA = draftMock.gets.length;
  await app.keyboard.press("enter");
  await app.waitUntil(() => sentMessages.length === 1);
  await app.wait(900);
  await captureStep(app, "02-after-send-fast", { label: "发送后 900ms：输入框保持为空且不回弹", settleFrames: 2 });

  const afterSendNonEmptyPutsA = draftMock.puts
    .slice(putMarkA)
    .filter((p) => p.scope === "chief:p1" && p.content.length > 0);
  const afterSendGetsA = draftMock.gets.slice(getMarkA).filter((g) => g.scope === "chief:p1");
  expect(afterSendNonEmptyPutsA).toEqual([]);
  expect(afterSendGetsA).toEqual([]);
  expect(app.value("composer-input")).toBe("");
  expect(Math.round(app.layout("composer-bar")?.height ?? 0)).toBe(38);
  expect(draftMock.store.has("chief:p1")).toBe(false);

  // Scenario B: Type ordered list, wait >650ms so draft persists on server, then press Enter.
  await typeOrderedList(app);
  await app.waitUntil(() => (app.value("composer-input") ?? "").includes("界面要精简一点"));
  await app.wait(700);
  const putMarkB = draftMock.puts.length;
  const getMarkB = draftMock.gets.length;
  await app.keyboard.press("enter");
  await app.waitUntil(() => sentMessages.length === 2);
  await app.wait(900);
  await captureStep(app, "03-after-send-persisted", { label: "落库后发送 900ms：输入框保持为空", settleFrames: 2 });

  const afterSendNonEmptyPutsB = draftMock.puts
    .slice(putMarkB)
    .filter((p) => p.scope === "chief:p1" && p.content.length > 0);
  const afterSendGetsB = draftMock.gets.slice(getMarkB).filter((g) => g.scope === "chief:p1");
  expect(afterSendNonEmptyPutsB).toEqual([]);
  expect(afterSendGetsB).toEqual([]);
  expect(app.value("composer-input")).toBe("");
  expect(Math.round(app.layout("composer-bar")?.height ?? 0)).toBe(38);
  expect(draftMock.store.has("chief:p1")).toBe(false);

  // Negative control: sibling project chief:p2 draft remains untouched.
  await app.press("project-open-p2");
  await app.waitUntil(() => app.value("composer-input") === "Sibling project draft untouched");
  expect(draftMock.store.get("chief:p2")?.content).toBe("Sibling project draft untouched");
});

test("single-composer ordered list send clears cleanly without draft server", async () => {
  const sentBodies: string[] = [];
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*/stream*": sse(),
      "GET *api/conversations/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "POST *api/conversations/*/messages": (req: { body?: string }) => {
        const parsed = JSON.parse(req.body ?? "{}") as { content?: string };
        sentBodies.push(String(parsed.content ?? ""));
        return {
          status: 201,
          body: {
            id: `solo-${sentBodies.length}`,
            message: { id: `solo-${sentBodies.length}`, role: "user", content: parsed.content ?? "", createdAt: Date.now() },
          },
        };
      },
    } as never,
  });

  await app.waitFor("composer-input");
  await typeOrderedList(app);
  await app.waitUntil(() => (app.value("composer-input") ?? "").includes("界面要精简一点"));
  await app.keyboard.press("enter");
  await app.waitUntil(() => sentBodies.length === 1);
  await app.wait(200);
  console.log("SOLO_AFTER", JSON.stringify({ value: app.value("composer-input"), height: app.layout("composer-bar")?.height, sentBodies }));
  expect(app.value("composer-input")).toBe("");
});
