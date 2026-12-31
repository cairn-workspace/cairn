import { expect, type OpenOptions, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep } from "../capture-steps";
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
  projects: [{ id: "p1", name: "cairn", icon: "flask-conical", color: "teal" }],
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

test("Mac mini native capture: sending list + attachment with warm StageCoordinatorPortal leaves composer empty", async () => {
  const store = new Map<string, { content: string; updatedAt: number }>();
  const puts: Array<{ scope: string; content: string }> = [];
  const sent: Array<{ content?: string }> = [];
  const postedMessages: Array<{
    id: string;
    role: "user";
    content: string;
    clientMessageId?: string;
    createdAt: number;
  }> = [];
  let grantSeq = 0;
  let tick = 100;
  const scopeOf = (url: string) => url.split("/drafts/")[1]?.split("?")[0] ?? "";

  const network: Network = {
    "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
    "GET *api/conversations/*/stream*": {
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: ": open\n\n",
      parts: [],
      open: true,
    },
    "GET *api/conversations/*/messages*": () => ({
      status: 200,
      body: { messages: postedMessages },
    }),
    "GET *api/attachments/*": {
      status: 200,
      headers: { "content-type": "image/png" },
      body: TINY_PNG,
    },
    "GET *api/todos/*/messages*": { status: 200, body: { messages: [] } },
    "GET *api/oar/sessions/oar-t1*": {
      status: 200,
      body: { session: { id: "oar-t1", runtime: "claude", status: "running", queuedInputs: [] } },
    },
    "GET *api/oar/sessions/oar-t1/records*": { status: 200, body: { records: [] } },
    "GET *api/teams/team-demo/drafts/*": (req) => ({
      status: 200,
      body: store.get(scopeOf(req.url)) ?? { content: "", updatedAt: null },
    }),
    "PUT *api/teams/team-demo/drafts/*": (req) => {
      const scope = scopeOf(req.url);
      const content = (JSON.parse(req.body ?? "{}") as { content?: string }).content ?? "";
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
    "POST *api/uploads/grant": (req) => {
      grantSeq += 1;
      const ext = ((JSON.parse(String(req.body ?? "{}")) as { fileName?: string }).fileName ?? "png").split(".").pop() || "png";
      return {
        status: 200,
        body: { uploadUrl: "/api/uploads", grant: `grant-${grantSeq}`, key: `team/att_${grantSeq}.${ext}`, attachmentId: `att_${grantSeq}` },
      };
    },
    "POST *api/uploads/upload": () => ({ status: 201, body: { ok: true } }),
    "POST *api/conversations/chief-p1/messages": (req) => {
      const body = JSON.parse(String(req.body ?? "{}")) as {
        content?: string;
        clientMessageId?: string;
      };
      sent.push(body);
      const saved = {
        id: `msg-${sent.length}`,
        role: "user" as const,
        content: body.content ?? "",
        clientMessageId: body.clientMessageId,
        createdAt: Date.now(),
      };
      postedMessages.push(saved);
      return {
        status: 200,
        delay: 600,
        body: {
          message: saved,
          thread: { id: "chief-p1", projectId: "p1", pending: [] },
        },
      };
    },
  };

  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network,
  });

  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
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
  await captureStep(app, "01-composer-before-send", { label: "发送前（编号列表+附件）" });

  await app.keyboard.press("enter");
  await app.waitUntil(() => sent.length === 1);
  await app.wait(1200);
  await captureStep(app, "02-composer-after-send", { label: "发送后（输入框已清空）" });

  expect(sent.length).toBe(1);
  expect(app.value("composer-input")).toBe("");
  expect(store.has("chief:p1")).toBe(false);
  expect(app.texts().some((line) => line.includes("还有提交反馈的问题"))).toBe(true);
  expect(puts.at(-1)?.content).toBe("");
});
