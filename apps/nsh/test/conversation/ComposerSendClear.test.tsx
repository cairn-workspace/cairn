import { expect, type OpenOptions, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

const TINY_PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  ),
);

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen" },
  projects: [
    { id: "p1", name: "cairn", icon: "flask-conical", color: "teal" },
    { id: "p2", name: "other", icon: "folder", color: "blue" },
  ],
  todos: [
    {
      id: "t1",
      title: "页面排版重排与空内容清理",
      projectId: "p1",
      section: "working",
      phase: "building",
      oarSessionId: "oar-t1",
      execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" },
    },
  ],
  machines: [{ id: "m1", name: "Studio", kind: "local", online: true }],
  chiefThreads: [
    { id: "chief-1", projectId: null, title: "Coordinator", pending: [] },
    { id: "chief-p1", projectId: "p1", title: "cairn", pending: [] },
    { id: "chief-p2", projectId: "p2", title: "other", pending: [] },
  ],
  coordinatorChief: { threadId: "chief-1" },
};

const FEEDBACK_LIST_TEXT = [
  "还有提交反馈的问题：",
  "",
  "1. 界面要精简一点，不该有的文字就不要有。",
  "2. 提交反馈时肯定要添加附件，附带最新日志是肯定要的。",
  "3. 按下 Command + Return 时，应该先预览，用户觉得没问题再提交。",
  "4. 添加附件直接弄个加号就行了，没必要这样",
].join("\n");

function createDraftServer(
  initial: Record<string, { content: string; updatedAt: number | null }> = {},
) {
  const store = new Map(Object.entries(initial));
  const puts: Array<{ scope: string; content: string }> = [];
  const gets: string[] = [];
  let tick = 100;
  const scopeOf = (url: string) => url.split("/drafts/")[1]?.split("?")[0] ?? "";
  return {
    store,
    puts,
    gets,
    routes: {
      "GET *api/teams/team-demo/drafts/*": (req) => {
        const scope = scopeOf(req.url);
        gets.push(scope);
        return { status: 200, body: store.get(scope) ?? { content: "", updatedAt: null } };
      },
      "PUT *api/teams/team-demo/drafts/*": (req) => {
        const scope = scopeOf(req.url);
        const parsed = JSON.parse(req.body ?? "{}") as { content?: string };
        const content = parsed.content ?? "";
        puts.push({ scope, content });
        if (content === "") {
          store.delete(scope);
          return { status: 200, body: { content: "", updatedAt: null } };
        }
        tick += 1;
        const snap = { content, updatedAt: tick };
        store.set(scope, snap);
        return { status: 200, body: snap };
      },
    } satisfies Network,
  };
}

function createUploadRoutes() {
  let grantSeq = 0;
  return {
    "POST *api/uploads/grant": (req) => {
      grantSeq += 1;
      const body = (typeof req.body === "string" ? JSON.parse(req.body) : {}) as { fileName?: string };
      const ext = (body.fileName ?? "bin").split(".").pop() || "bin";
      return {
        status: 200,
        body: {
          uploadUrl: "/api/uploads",
          grant: `grant-${grantSeq}`,
          key: `team/att_${grantSeq}.${ext}`,
          attachmentId: `att_${grantSeq}`,
        },
      };
    },
    "POST *api/uploads/upload": () => ({ status: 201, body: { ok: true } }),
  } satisfies Network;
}

const openApp = (network: Network, clipboard?: string) =>
  open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    ...(clipboard !== undefined ? { clipboard } : {}),
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*/stream*": {
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: ": open\n\n",
        parts: [],
        open: true,
      },
      "GET *api/conversations/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/todos/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions/oar-t1*": {
        status: 200,
        body: { session: { id: "oar-t1", runtime: "claude", status: "running", queuedInputs: [] } },
      },
      "GET *api/oar/sessions/oar-t1/records*": { status: 200, body: { records: [] } },
      ...createUploadRoutes(),
      ...network,
    },
  });

test("repro 1: project view with warm StageCoordinatorPortal clears composer and keeps it empty after delayed send with list + attachment", async () => {
  const drafts = createDraftServer();
  const sent: Array<{ content?: string }> = [];
  const app = await openApp(
    {
      ...drafts.routes,
      "POST *api/conversations/chief-p1/messages": (req) => {
        const body = JSON.parse(String(req.body ?? "{}")) as { content?: string };
        sent.push(body);
        return {
          status: 200,
          delay: 600,
          body: {
            message: {
              id: `msg-${sent.length}`,
              role: "user",
              content: body.content ?? "",
              createdAt: Date.now(),
            },
            thread: { id: "chief-p1", projectId: "p1", pending: [] },
          },
        };
      },
    },
    FEEDBACK_LIST_TEXT,
  );

  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  // Wait > 150ms so StageCoordinatorPortal warm-mounts, then switch to project p1.
  await app.wait(300);
  await app.waitFor("project-open-p1");
  await app.press("project-open-p1");
  await app.wait(150);

  await app.press("composer-plus-btn");
  await app.waitFor("composer-action-images");
  app.onPick(() => [{ name: "screenshot.png", data: TINY_PNG }]);
  await app.press("composer-action-images");
  await app.waitUntil(() => app.shows("composer-send-btn"));

  await app.paste("composer-input", { text: FEEDBACK_LIST_TEXT });
  await app.waitUntil(() => app.texts().includes("还有提交反馈的问题：") && app.texts().includes("4."));

  await app.keyboard.press("enter");
  await app.waitUntil(() => sent.length === 1);
  // Wait past the 600ms delayed response and 500ms draft debounce window.
  await app.wait(1200);

  expect(sent.length).toBe(1);
  expect(sent[0]?.content).toContain("还有提交反馈的问题");
  expect(sent[0]?.content).toContain("att_1");
  expect(app.value("composer-input")).toBe("");
  expect(drafts.store.has("chief:p1")).toBe(false);
  expect(drafts.puts.every((put) => put.content === "")).toBe(true);
});

test("repro 2: stale server draft and late activation during delayed send never refill composer", async () => {
  const drafts = createDraftServer({
    "chief:p1": { content: "旧草稿内容", updatedAt: 1 },
  });
  let releaseDraftGet: (() => void) | null = null;
  let blockNextGet = false;
  const sent: Array<{ content?: string }> = [];
  const app = await openApp({
    ...drafts.routes,
    "GET *api/teams/team-demo/drafts/chief:p1": (req) => {
      drafts.gets.push("chief:p1");
      if (blockNextGet) {
        blockNextGet = false;
        return new Promise((resolve) => {
          releaseDraftGet = () =>
            resolve({ status: 200, body: { content: "旧草稿内容", updatedAt: 1 } });
        });
      }
      void req;
      return { status: 200, body: drafts.store.get("chief:p1") ?? { content: "", updatedAt: null } };
    },
    "POST *api/conversations/chief-p1/messages": (req) => {
      const body = JSON.parse(String(req.body ?? "{}")) as { content?: string };
      sent.push(body);
      return {
        status: 200,
        delay: 400,
        body: {
          message: {
            id: `msg-${sent.length}`,
            role: "user",
            content: body.content ?? "",
            createdAt: Date.now(),
          },
          thread: { id: "chief-p1", projectId: "p1", pending: [] },
        },
      };
    },
  });

  await app.waitFor("project-open-p1");
  await app.press("project-open-p1");
  await app.waitUntil(() => app.value("composer-input") === "旧草稿内容");

  await app.type("composer-input", " 追加最新句子");
  await app.wait(600);
  blockNextGet = true;
  await app.press("composer-send-btn");
  await app.waitUntil(() => sent.length === 1);
  // Trigger a late GET response while the send is in flight.
  await app.wait(100);
  if (releaseDraftGet) (releaseDraftGet as () => void)();
  await app.wait(600);

  expect(app.value("composer-input")).toBe("");
  expect(drafts.store.has("chief:p1")).toBe(false);
});

test("repro 3: pressing Enter inside an ordered list clears composer immediately and keeps it empty", async () => {
  const drafts = createDraftServer();
  const sent: Array<{ content?: string }> = [];
  const app = await openApp(
    {
      ...drafts.routes,
      "POST *api/conversations/chief-1/messages": (req) => {
        const body = JSON.parse(String(req.body ?? "{}")) as { content?: string };
        sent.push(body);
        return {
          status: 200,
          body: {
            message: {
              id: `msg-${sent.length}`,
              role: "user",
              content: body.content ?? "",
              createdAt: Date.now(),
            },
            thread: { id: "chief-1", projectId: null, pending: [] },
          },
        };
      },
    },
    FEEDBACK_LIST_TEXT,
  );

  await app.waitFor("composer-input");
  await app.paste("composer-input", { text: FEEDBACK_LIST_TEXT });
  await app.waitUntil(() => app.texts().includes("还有提交反馈的问题：") && app.texts().includes("4."));

  await app.keyboard.press("enter");
  await app.waitUntil(() => sent.length === 1);
  await app.wait(200);

  expect(sent[0]?.content).toContain("还有提交反馈的问题");
  expect(sent[0]?.content).toContain("4. 添加附件");
  expect(app.value("composer-input")).toBe("");
});

test("repro 4: typing during in-flight send preserves new draft, sibling scopes stay isolated, and failed send restores draft", async () => {
  const drafts = createDraftServer({
    chief: { content: "Coordinator 兄弟草稿", updatedAt: 10 },
    "todo:t1": { content: "Worker 兄弟草稿", updatedAt: 11 },
  });
  let failSend = false;
  const sent: Array<{ content?: string }> = [];
  const app = await openApp({
    ...drafts.routes,
    "POST *api/conversations/chief-p1/messages": (req) => {
      const body = JSON.parse(String(req.body ?? "{}")) as { content?: string };
      sent.push(body);
      if (failSend) {
        return { status: 500, delay: 200, body: { error: "server error" } };
      }
      return {
        status: 200,
        delay: 500,
        body: {
          message: {
            id: `msg-${sent.length}`,
            role: "user",
            content: body.content ?? "",
            createdAt: Date.now(),
          },
          thread: { id: "chief-p1", projectId: "p1", pending: [] },
        },
      };
    },
  });

  await app.waitFor("project-open-p1");
  await app.press("project-open-p1");
  await app.waitFor("composer-input");
  await app.type("composer-input", "第一条消息");
  await app.press("composer-send-btn");
  await app.waitUntil(() => app.value("composer-input") === "");

  // Type a second message while the first send is still in flight.
  await app.type("composer-input", "第二条");
  await app.waitUntil(() => sent.length === 1);
  await app.wait(700);
  expect(app.value("composer-input")).toBe("第二条");

  // Sibling scopes remain untouched.
  expect(drafts.store.get("chief")?.content).toBe("Coordinator 兄弟草稿");
  expect(drafts.store.get("todo:t1")?.content).toBe("Worker 兄弟草稿");

  // Now fail a send and verify draft is restored without affecting siblings.
  failSend = true;
  await app.press("composer-send-btn");
  await app.waitUntil(() => sent.length === 2);
  await app.wait(400);
  expect(app.value("composer-input")).toBe("第二条");
  expect(drafts.store.get("chief")?.content).toBe("Coordinator 兄弟草稿");
  expect(drafts.store.get("todo:t1")?.content).toBe("Worker 兄弟草稿");
});

test("stress 1: high-latency 1500ms send + overlapping 1800ms draft PUT + Worker panel toggle + attachment + ordered list stays empty (fast & persisted)", async () => {
  const drafts = createDraftServer({
    "chief:p2": { content: "Sibling project draft untouched", updatedAt: 50 },
  });
  const sent: Array<{ content?: string }> = [];
  let slowPutPending = false;
  const app = await openApp(
    {
      ...drafts.routes,
      "PUT *api/teams/team-demo/drafts/chief:p1": (req) => {
        const content = (JSON.parse(req.body ?? "{}") as { content?: string }).content ?? "";
        drafts.puts.push({ scope: "chief:p1", content });
        const delay = content !== "" && !slowPutPending ? 1800 : 0;
        if (delay > 0) slowPutPending = true;
        if (content === "") drafts.store.delete("chief:p1");
        else drafts.store.set("chief:p1", { content, updatedAt: Date.now() });
        return { status: 200, delay, body: { content, updatedAt: content === "" ? null : Date.now() } };
      },
      "POST *api/conversations/chief-p1/messages": (req) => {
        const body = JSON.parse(String(req.body ?? "{}")) as { content?: string };
        sent.push(body);
        return {
          status: 200,
          delay: 1500,
          body: {
            message: { id: `msg-${sent.length}`, role: "user", content: body.content ?? "", createdAt: Date.now() },
            thread: { id: "chief-p1", projectId: "p1", pending: [] },
          },
        };
      },
    },
    FEEDBACK_LIST_TEXT,
  );

  await app.waitFor("project-open-p1");
  await app.press("project-open-p1");
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("right-panel");
  await app.wait(300);

  // Fast send (<500ms) while Worker is OPEN, then toggle Worker CLOSED -> OPEN mid-flight.
  await app.press("composer-plus-btn");
  await app.waitFor("composer-action-images");
  app.onPick(() => [{ name: "screenshot.png", data: TINY_PNG }]);
  await app.press("composer-action-images");
  await app.waitUntil(() => app.shows("composer-send-btn"));
  await app.paste("composer-input", { text: FEEDBACK_LIST_TEXT });
  await app.waitUntil(() => app.texts().includes("4."));
  await app.wait(50);

  const putMarkA = drafts.puts.length;
  const getMarkA = drafts.gets.length;
  await app.keyboard.press("enter");
  await app.waitUntil(() => sent.length === 1);
  // Toggle right Worker panel closed and open while send is still in flight.
  await app.press("project-open-p1");
  await app.wait(120);
  await app.press("worker-row-t1");
  await app.wait(2100);

  expect(drafts.puts.slice(putMarkA).filter((p) => p.scope === "chief:p1" && p.content !== "")).toEqual([]);
  expect(drafts.gets.slice(getMarkA).filter((g) => g === "chief:p1")).toEqual([]);
  expect(app.value("composer-input")).toBe("");
  expect(Math.round(app.layout("composer-bar")?.height ?? 0)).toBe(38);
  expect(drafts.store.has("chief:p1")).toBe(false);

  // Persisted draft send (>700ms) with Worker CLOSED.
  await app.press("project-open-p1");
  await app.wait(100);
  await app.paste("composer-input", { text: FEEDBACK_LIST_TEXT });
  await app.waitUntil(() => app.texts().includes("4."));
  await app.wait(700);
  const putMarkB = drafts.puts.length;
  const getMarkB = drafts.gets.length;
  await app.keyboard.press("enter");
  await app.waitUntil(() => sent.length === 2);
  await app.wait(1800);

  expect(drafts.puts.slice(putMarkB).filter((p) => p.scope === "chief:p1" && p.content !== "")).toEqual([]);
  expect(drafts.gets.slice(getMarkB).filter((g) => g === "chief:p1")).toEqual([]);
  expect(app.value("composer-input")).toBe("");
  expect(Math.round(app.layout("composer-bar")?.height ?? 0)).toBe(38);
  expect(drafts.store.has("chief:p1")).toBe(false);

  // Negative control: sibling project chief:p2 draft remains untouched.
  await app.press("project-open-p2");
  await app.waitUntil(() => app.value("composer-input") === "Sibling project draft untouched");
  expect(drafts.store.get("chief:p2")?.content).toBe("Sibling project draft untouched");
});

test("stress 2: switching away to Coordinator and back mid-send never leaks sibling draft into sending composer", async () => {
  const drafts = createDraftServer({
    chief: { content: "Coordinator 兄弟草稿", updatedAt: 10 },
  });
  const sent: Array<{ content?: string }> = [];
  const app = await openApp({
    ...drafts.routes,
    "POST *api/conversations/chief-p1/messages": (req) => {
      const body = JSON.parse(String(req.body ?? "{}")) as { content?: string };
      sent.push(body);
      return {
        status: 200,
        delay: 1400,
        body: {
          message: { id: `msg-${sent.length}`, role: "user", content: body.content ?? "", createdAt: Date.now() },
          thread: { id: "chief-p1", projectId: "p1", pending: [] },
        },
      };
    },
  });

  await app.waitFor("project-open-p1");
  await app.press("project-open-p1");
  await app.type("composer-input", "切换测试长消息");
  await app.press("composer-send-btn");
  await app.waitUntil(() => sent.length === 1);
  await app.wait(100);

  // Switch away to Coordinator (has its own draft) then immediately back to p1 while POST is still in flight.
  await app.press("nav-coordinator");
  await app.waitUntil(() => app.value("composer-input") === "Coordinator 兄弟草稿");
  await app.press("project-open-p1");
  await app.wait(1600);

  expect(app.value("composer-input")).toBe("");
  expect(drafts.store.has("chief:p1")).toBe(false);
  expect(drafts.store.get("chief")?.content).toBe("Coordinator 兄弟草稿");
});

test("stress 3: single-composer ordered list send clears cleanly without draft server", async () => {
  const sentBodies: string[] = [];
  const app = await openApp(
    {
      "POST *api/conversations/*/messages": (req) => {
        const parsed = JSON.parse(String(req.body ?? "{}")) as { content?: string };
        sentBodies.push(String(parsed.content ?? ""));
        return {
          status: 201,
          body: {
            id: `solo-${sentBodies.length}`,
            message: { id: `solo-${sentBodies.length}`, role: "user", content: parsed.content ?? "", createdAt: Date.now() },
          },
        };
      },
    },
    FEEDBACK_LIST_TEXT,
  );

  await app.waitFor("composer-input");
  await app.paste("composer-input", { text: FEEDBACK_LIST_TEXT });
  await app.waitUntil(() => app.texts().includes("4."));
  await app.keyboard.press("enter");
  await app.waitUntil(() => sentBodies.length === 1);
  await app.wait(250);
  expect(app.value("composer-input")).toBe("");
});
