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
  expect(String(sentBodies[1]?.content)).toContain("按新数量生成采购清单");
  expect(String(sentBodies[1]?.content)).toContain("[ReplyUi state: n=9]");
  await app.waitFor("总管已收到：按新数量生成采购清单");

  await app.type("composer-input", "顺便发一份英文版");
  await app.keyboard.press("enter");
  await app.waitUntil(() => sentBodies.length === 3);
  expect(String(sentBodies[2]?.content)).toBe("顺便发一份英文版");
  expect(String(sentBodies[2]?.content)).not.toContain("[ReplyUi state:");
});
