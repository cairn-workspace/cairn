import { readFile, unlink } from "fs/promises";
import { homedir } from "os";
import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const TOKEN_TS_LINES = Array.from({ length: 60 }, (_, idx) => {
  const lineNo = idx + 1;
  if (lineNo === 42) return "export async function refreshOAuthToken(refreshToken: string) {";
  if (lineNo === 45) return "  // Serialize concurrent refreshes with single-flight lock";
  if (lineNo === 55) return "}";
  return `// apps/server/src/auth/token.ts line ${lineNo}`;
}).join("\n");

const ARCH_HTML = "<!doctype html><html><body><h1>Cairn Architecture</h1><p>Coordinator -&gt; Runner -&gt; NSH</p></body></html>";

const ALL_ACTIONS_REPLY = `部署检查已就绪，下面的按钮分别触发全部 8 个宿主动作：

<script>
const [replicas, setReplicas] = useState(3);
</script>
<Card title="灰度发布动作面板">
  <Counter label="副本数" value={replicas} min={2} max={12} onChange={setReplicas} />
  <Row gap="small">
    <Button onClick={() => cairn.copy("pnpm --filter @cairn/server test")}>复制命令</Button>
    <Button onClick={() => cairn.toast("配置校验已通过", "ok")}>提示通知</Button>
    <Button onClick={() => cairn.openFile("apps/server/src/auth/token.ts", { line: 42, endLine: 55 })}>查看源码</Button>
    <Button onClick={() => cairn.openTask("todo-42")}>打开任务</Button>
  </Row>
  <Row gap="small">
    <Button onClick={() => cairn.openPreview("architecture.html")}>打开预览</Button>
    <Button onClick={() => cairn.download("migration-plan.csv", "service,replicas,region\\napi," + replicas + ",ap-east-1\\n")}>导出CSV</Button>
    <Button onClick={() => cairn.draft("请先在 staging 验证 token.ts:42-55 再灰度")}>填入草稿</Button>
    <Button variant="primary" onClick={() => cairn.send("批准按 ap-east-1 " + replicas + " 副本执行灰度发布")}>直接发送</Button>
  </Row>
</Card>`;

test("ReplyUi executes all 8 cairn.* host actions end-to-end inside App", async () => {
  const exportPath = `${homedir()}/cairn-replyui-export-${Date.now()}-${Math.random().toString(16).slice(2)}.csv`;
  const pickedSaveOpts: Array<{ fileName?: string; title?: string }> = [];
  const fileRequests: Array<Record<string, unknown>> = [];
  const sentBodies: Array<Record<string, unknown>> = [];
  let designRequests = 0;

  const serverMessages: Array<{ id: string; role: string; content: string; createdAt: number }> = [
    {
      id: "m-1",
      role: "user",
      content: "给我一个包含全部宿主动作的灰度发布检查卡",
      createdAt: Date.now() - 100_000,
    },
    {
      id: "m-2",
      role: "assistant",
      content: ALL_ACTIONS_REPLY,
      createdAt: Date.now() - 90_000,
    },
  ];

  try {
    const app = await open("../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 820,
      colorScheme: "light",
      storage: {
        [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      },
      modules: {
        "nsh/desktop": {
          "FileDialog.saveFile": async (opts: { fileName?: string; title?: string }) => {
            pickedSaveOpts.push(opts);
            return exportPath;
          },
        },
      },
      network: {
        "GET *api/bootstrap": {
          status: 200,
          body: {
            teamId: "team-demo",
            user: { id: "u1", name: "Alex Chen", locale: "zh-CN" },
            projects: [],
            todos: [
              {
                id: "todo-42",
                title: "修复 OAuth Token 刷新竞态",
                phase: "running",
                oarSessionId: "oar-42",
                projectId: null,
                createdAt: Date.now() - 300_000,
                updatedAt: Date.now() - 20_000,
              },
            ],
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
        "GET *api/oar/sessions/oar-42/records*": {
          status: 200,
          body: {
            sessionId: "oar-42",
            latestGlobalSeq: 1,
            records: [
              {
                sessionId: "oar-42",
                runEpoch: 1,
                oarSeq: 1,
                globalSeq: 1,
                kind: "assistant",
                at: Date.now() - 30_000,
                payload: { text: "正在为 refreshOAuthToken 补充 single-flight 互斥锁与竞态单测。" },
              },
            ],
          },
        },
        "GET *api/oar/sessions/*/records*": {
          status: 200,
          body: { records: [], summary: {}, latestGlobalSeq: 0 },
        },
        "GET *api/threads/conv-demo/design*": () => {
          designRequests += 1;
          return {
            status: 200,
            body: {
              pages: [
                {
                  fileName: "architecture.html",
                  kind: "page",
                  current: {
                    id: "art-arch-1",
                    seq: 1,
                    attachmentId: "att-arch-1",
                  },
                },
              ],
            },
          };
        },
        "GET *api/attachments/att-arch-1*": {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
          body: ARCH_HTML,
        },
        "GET *api/conversations/conv-demo/messages*": () => ({
          status: 200,
          body: { messages: [...serverMessages] },
        }),
        "POST *api/conversations/conv-demo/messages/m-2/file": (req) => {
          const body = (typeof req.body === "string" ? JSON.parse(req.body) : (req.body ?? {})) as Record<string, unknown>;
          fileRequests.push(body);
          return {
            status: 200,
            body: { status: "ok", text: TOKEN_TS_LINES },
          };
        },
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

    // 1. cairn.copy
    await app.waitFor("reply-button-复制命令");
    await app.press("reply-button-复制命令");
    await app.waitUntil(() => app.texts().some((line) => line.includes("已复制") || line.includes("Copied")));

    // 2. cairn.toast
    await app.press("reply-button-提示通知");
    await app.waitUntil(() => app.texts().some((line) => line.includes("配置校验已通过")));

    // 3. cairn.openFile
    await app.press("reply-button-查看源码");
    await app.waitUntil(() => fileRequests.length === 1);
    expect(fileRequests[0]?.path).toBe("apps/server/src/auth/token.ts");
    await app.waitFor("outputs-webview-container");
    await app.waitUntil(() => app.texts().some((line) => line.includes("token.ts")));

    // 4. cairn.openTask
    await app.press("reply-button-打开任务");
    await app.waitFor("task-thread-tab-todo-42");
    await app.waitUntil(() => app.texts().some((line) => line.includes("修复 OAuth Token 刷新竞态")));

    // 5. cairn.openPreview (lazy-loads design artifacts when right panel started closed)
    await app.press("reply-button-打开预览");
    await app.waitUntil(() => designRequests >= 1);
    await app.waitUntil(() => app.texts().some((line) => line.includes("architecture.html")));
    await app.waitFor("outputs-webview-container");

    // 6. cairn.download
    await app.press("reply-button-导出CSV");
    await app.waitUntil(() => pickedSaveOpts.length === 1);
    await app.waitUntil(() => app.texts().some((line) => line.includes("migration-plan.csv")));
    expect(pickedSaveOpts[0]?.fileName).toBe("migration-plan.csv");
    const savedCsv = await readFile(exportPath, "utf8");
    expect(savedCsv).toBe("service,replicas,region\napi,3,ap-east-1\n");

    // 7. cairn.draft
    await app.press("reply-button-填入草稿");
    await app.waitUntil(() => app.texts().some((line) => line.includes("请先在 staging 验证 token.ts:42-55 再灰度")));

    // 8. cairn.send
    await app.press("reply-button-直接发送");
    await app.waitUntil(() => sentBodies.length === 1);
    expect(sentBodies[0]?.content).toBe("批准按 ap-east-1 3 副本执行灰度发布");
    expect(sentBodies[0]?.replyUiContext).toBeUndefined();
    await app.waitFor("总管已收到：批准按 ap-east-1 3 副本执行灰度发布");
  } finally {
    await unlink(exportPath).catch(() => {});
  }
});
