import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const REPLY_CONTENT = `当前为推荐生产配置，你可以先调整参数，再点按钮或直接追问：

<script>
const [replicas, setReplicas] = useState(3);
const [multiAz, setMultiAz] = useState(true);
const [region, setRegion] = useState("ap-east-1");
const estMonthly = () => replicas * (multiAz ? 120 : 75) + (region === "eu-central-1" ? 40 : 0);
</script>
<Card title="生产部署配置">
  <Counter label="副本数" value={replicas} min={2} max={16} onChange={setReplicas} />
  <Switch label="多可用区容灾" checked={multiAz} onChange={setMultiAz} />
  <Choice options={["ap-east-1", "us-west-2", "eu-central-1"]} value={region} onChange={setRegion} />
  <Table columns={["指标", "估算"]} rows={[["节点数量", \`\${replicas} 个\`], ["预计月费", \`$\${estMonthly()}\`]]} />
</Card>

<Row justify="end" gap="small">
  <Button variant="ghost" onClick={() => { setReplicas(3); setMultiAz(true); setRegion("ap-east-1"); }}>重置</Button>
  <Button onClick={() => cairn.draft("按 " + replicas + " 副本、" + (multiAz ? "多可用区" : "单可用区") + "、" + region + " 评估风险")}>填入草稿</Button>
  <Button variant="primary" onClick={() => cairn.send("按 " + replicas + " 副本、" + (multiAz ? "多可用区" : "单可用区") + "、" + region + " 生成迁移脚本")}>按当前配置生成迁移脚本</Button>
</Row>`;

test("ReplyUi delivers selected state to Coordinator via cairn.send and hidden single-turn replyUiContext metadata", async () => {
  const sentBodies: Array<Record<string, unknown>> = [];
  const serverMessages: Array<{ id: string; role: string; content: string; createdAt: number }> = [
    {
      id: "m-1",
      role: "user",
      content: "给我一张可交互的生产部署配置卡",
      createdAt: Date.now() - 100_000,
    },
    {
      id: "m-2",
      role: "assistant",
      content: REPLY_CONTENT,
      createdAt: Date.now() - 90_000,
    },
  ];

  const app = await open("../../App.tsx", {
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
        const hiddenCtx = typeof body.replyUiContext === "string" ? body.replyUiContext : "";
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
          content: hiddenCtx
            ? `已通过隐藏字段收到配置（${hiddenCtx.replace("[ReplyUi state: ", "").replace("]", "")}）`
            : `总管已收到：${content}`,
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

  await app.waitFor("reply-button-按当前配置生成迁移脚本");
  await app.press("reply-choice-us-west-2");
  await app.press("reply-button-按当前配置生成迁移脚本");
  await app.waitUntil(() => sentBodies.length === 1);
  expect(sentBodies[0]?.content).toBe("按 3 副本、多可用区、us-west-2 生成迁移脚本");
  expect(sentBodies[0]?.replyUiContext).toBeUndefined();
  await app.waitFor("总管已收到：按 3 副本、多可用区、us-west-2 生成迁移脚本");

  // Modify multiple controls, then ask an open-ended question in the composer.
  // User bubble stays clean prose; edited controls ride in hidden replyUiContext.
  await app.press("reply-counter-more");
  await app.waitFor("4 个");
  await app.press("reply-choice-eu-central-1");
  await app.waitFor("composer-input");
  await app.type("composer-input", "帮我估算这套配置的月度费用和 failover 方案");
  await app.keyboard.press("enter");
  await app.waitUntil(() => sentBodies.length === 2);
  expect(sentBodies[1]?.content).toBe("帮我估算这套配置的月度费用和 failover 方案");
  expect(String(sentBodies[1]?.content)).not.toContain("[ReplyUi state:");
  expect(String(sentBodies[1]?.replyUiContext ?? "")).toContain("[ReplyUi state:");
  expect(String(sentBodies[1]?.replyUiContext ?? "")).toContain("replicas=4");
  expect(String(sentBodies[1]?.replyUiContext ?? "")).toContain("region=eu-central-1");
  await app.waitUntil(() =>
    app.texts().some((line) => line.includes("已通过隐藏字段收到配置") && line.includes("replicas=4")),
  );
  // Confirm no visible element anywhere leaks "[ReplyUi state:" while the user bubble stays clean!
  expect(app.texts().some((line) => line.includes("[ReplyUi state:"))).toBe(false);
  expect(app.texts()).toContain("帮我估算这套配置的月度费用和 failover 方案");

  // Follow-up turn must NOT carry stale replyUiContext.
  await app.type("composer-input", "顺便附一份回滚步骤");
  await app.keyboard.press("enter");
  await app.waitUntil(() => sentBodies.length === 3);
  expect(sentBodies[2]?.content).toBe("顺便附一份回滚步骤");
  expect(sentBodies[2]?.replyUiContext).toBeUndefined();
});
