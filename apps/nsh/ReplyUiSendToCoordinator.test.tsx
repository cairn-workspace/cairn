import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

const REPLY_CONTENT = `按 7 个算，调整后可以直接发给总管：

<script>
const [n, setN] = useState(7);
const [mode, setMode] = useState("烤箱");
const grams = (g) => Math.round((g * n) / 3);
</script>
<Card title="贝果配方">
  <Counter label="做几个" value={n} min={1} max={24} onChange={setN} />
  <Choice options={["烤箱", "空气炸锅"]} value={mode} onChange={setMode} />
  <Table columns={["材料", "用量"]} rows={[["高筋面粉", \`\${grams(225)} g\`], ["水", \`\${grams(135)} ml\`]]} />
</Card>

<Row justify="end" gap="small">
  <Button variant="ghost" onClick={() => setN(7)}>重置</Button>
  <Button onClick={() => cairn.draft("按 " + n + " 个换成全麦配方")}>填入草稿</Button>
  <Button variant="primary" onPress={() => cairn.send("按 " + n + " 个、用" + mode + "换成全麦配方")}>直接发送</Button>
</Row>`;

test("ReplyUi delivers selected state to Coordinator via both cairn.send and single-turn composer backflow", async () => {
  const sentBodies: Array<Record<string, unknown>> = [];
  const serverMessages: Array<{ id: string; role: string; content: string; createdAt: number }> = [
    {
      id: "m-1",
      role: "user",
      content: "帮我算一个可交互的贝果配方",
      createdAt: Date.now() - 100_000,
    },
    {
      id: "m-2",
      role: "assistant",
      content: REPLY_CONTENT,
      createdAt: Date.now() - 90_000,
    },
  ];

  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 920,
    colorScheme: "light",
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
    },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh-CN" },
          projects: [],
          todos: [],
          machines: [],
          chiefThreads: [
            {
              id: "conv-demo",
              teamId: "team-demo",
              projectId: null,
              title: "Coordinator",
              createdAt: Date.now() - 120_000,
              updatedAt: Date.now() - 60_000,
            },
          ],
        },
      },
      "GET *api/oar/sessions/*/records*": {
        status: 200,
        body: { records: [], summary: {}, latestGlobalSeq: 0 },
      },
      "GET *api/conversations/conv-demo/messages*": () => ({
        status: 200,
        body: { messages: [...serverMessages] },
      }),
      "POST *api/conversations/conv-demo/messages*": (req) => {
        const body = (typeof req.body === "string" ? JSON.parse(req.body) : (req.body ?? {})) as Record<string, unknown>;
        sentBodies.push(body);
        const content = String(body.content ?? "");
        const seq = sentBodies.length;
        const userMsg = {
          id: `u-${seq}`,
          role: "user",
          content,
          createdAt: Date.now(),
        };
        const replyMsg = {
          id: `a-${seq}`,
          role: "assistant",
          content: `总管已收到：${content}`,
          createdAt: Date.now() + 1,
        };
        serverMessages.push(userMsg, replyMsg);
        return {
          status: 200,
          body: { message: userMsg },
        };
      },
    },
  });

  await app.waitFor("reply-button-直接发送");
  await app.press("reply-counter-more");
  await app.waitFor("600 g");
  await app.press("reply-choice-空气炸锅");

  await app.press("reply-button-直接发送");
  await app.waitUntil(() => sentBodies.length === 1);
  expect(sentBodies[0]?.content).toBe("按 8 个、用空气炸锅换成全麦配方");
  await app.waitFor("总管已收到：按 8 个、用空气炸锅换成全麦配方");

  await app.press("reply-counter-more");
  await app.waitFor("675 g");
  await app.waitFor("composer-input");
  await app.type("composer-input", "按新数量生成采购清单");
  await app.keyboard.press("enter");
  await app.waitUntil(() => sentBodies.length === 2);
  expect(String(sentBodies[1]?.content)).toBe("按新数量生成采购清单");
  expect(String(sentBodies[1]?.content)).not.toContain("[ReplyUi state:");
  expect(String(sentBodies[1]?.replyUiContext ?? "")).toContain("[ReplyUi state: n=9]");
  await app.waitFor("总管已收到：按新数量生成采购清单");

  await app.type("composer-input", "顺便发一份英文版");
  await app.keyboard.press("enter");
  await app.waitUntil(() => sentBodies.length === 3);
  expect(String(sentBodies[2]?.content)).toBe("顺便发一份英文版");
  expect(sentBodies[2]?.replyUiContext).toBeUndefined();
  expect(app.texts().some((line) => line.includes("[ReplyUi state:"))).toBe(false);
  await app.screenshot("dist/nsh-screenshots/01-reply-ui-hidden-context-light.png").catch(() => undefined);
});

const ALL_ACTIONS_CONTENT = `8 个宿主动作联调：

<script>
const bigPayload = () => {
  let buf = "xxxxxxxx";
  for (let i = 0; i < 20; i = i + 1) buf = buf + buf;
  return buf;
};
</script>

<Row gap="small">
  <Button onClick={() => cairn.draft("草稿内容")}>动作草稿</Button>
  <Button onClick={() => cairn.send("直发内容")}>动作发送</Button>
  <Button onClick={() => cairn.copy("已复制片段")}>动作复制</Button>
  <Button onClick={() => cairn.toast("自定义提示", "info")}>动作提示</Button>
</Row>
<Row gap="small">
  <Button onClick={() => cairn.openFile("src/app.ts", { line: 2 })}>动作文件</Button>
  <Button onClick={() => cairn.openTask("todo-demo")}>动作任务</Button>
  <Button onClick={() => cairn.openPreview("demo-app")}>动作预览</Button>
  <Button onClick={() => cairn.download("report.md", bigPayload())}>动作导出</Button>
</Row>`;

test("ReplyUi proves all 8 cairn.* host actions end-to-end", async () => {
  const sentBodies: Array<Record<string, unknown>> = [];
  const fileRequests: Array<Record<string, unknown>> = [];
  const serverMessages: Array<{ id: string; role: string; content: string; createdAt: number }> = [
    { id: "m-1", role: "user", content: "展示 8 个宿主动作", createdAt: Date.now() - 100_000 },
    { id: "m-2", role: "assistant", content: ALL_ACTIONS_CONTENT, createdAt: Date.now() - 90_000 },
  ];

  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 920,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh-CN" },
          projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
          todos: [
            {
              id: "todo-demo",
              title: "核对宿主动作",
              projectId: "p1",
              section: "working",
              phase: "building",
              seqNum: 7,
              oarSessionId: "oar-demo",
              app: { name: "demo-app", url: "http://127.0.0.1:4173", status: "running" },
            },
          ],
          machines: [],
          chiefThreads: [
            { id: "conv-demo", teamId: "team-demo", projectId: null, title: "Coordinator", createdAt: Date.now() - 120_000, updatedAt: Date.now() - 60_000 },
          ],
        },
      },
      "GET *api/oar/sessions/*/records*": { status: 200, body: { records: [], summary: {}, latestGlobalSeq: 0 } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/conversations/conv-demo/messages*": () => ({ status: 200, body: { messages: [...serverMessages] } }),
      "POST *api/conversations/conv-demo/messages/m-2/file*": (req) => {
        const body = (typeof req.body === "string" ? JSON.parse(req.body) : (req.body ?? {})) as Record<string, unknown>;
        fileRequests.push(body);
        return { status: 200, body: { status: "ok", text: "const a = 1;\nexport const b = 2;\n" } };
      },
      "POST *api/conversations/conv-demo/messages*": (req) => {
        const body = (typeof req.body === "string" ? JSON.parse(req.body) : (req.body ?? {})) as Record<string, unknown>;
        sentBodies.push(body);
        const content = String(body.content ?? "");
        const userMsg = { id: "u-host-1", role: "user", content, createdAt: Date.now() };
        serverMessages.push(userMsg);
        return { status: 200, body: { message: userMsg } };
      },
    },
  });

  await app.waitFor("reply-button-动作草稿");

  await app.press("reply-button-动作草稿");
  await app.waitUntil(() => app.texts().some((line) => line.includes("草稿内容")));

  await app.press("reply-button-动作发送");
  await app.waitUntil(() => sentBodies.length === 1);
  expect(sentBodies[0]?.content).toBe("直发内容");

  await app.press("reply-button-动作复制");
  await app.waitUntil(() => app.texts().some((line) => line.includes("已复制") || line.includes("Copied")));

  await app.press("reply-button-动作提示");
  await app.waitFor("自定义提示");

  await app.press("reply-button-动作文件");
  await app.waitUntil(() => fileRequests.length === 1);
  expect(fileRequests[0]?.path).toBe("src/app.ts");
  await app.waitUntil(() => app.texts().some((line) => line.includes("app.ts")));

  await app.press("reply-button-动作任务");
  await app.waitUntil(() => app.texts().some((line) => line.includes("核对宿主动作")));

  await app.press("reply-button-动作预览");
  await app.waitUntil(() => app.texts().some((line) => line.includes("demo-app")));
  await app.screenshot("dist/nsh-screenshots/02-reply-ui-host-actions-light.png").catch(() => undefined);

  await app.press("reply-button-动作导出");
  await app.waitUntil(() => app.texts().some((line) => line.includes("5 MiB")));
});
