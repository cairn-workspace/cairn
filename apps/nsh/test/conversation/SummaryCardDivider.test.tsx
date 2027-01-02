import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

async function openThreadWithDividers() {
  const app = await open("../../App.tsx", {
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          teams: [{ id: "team-demo", name: "Demo", automaticAccountSwitching: true }],
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "cairn" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
        },
      },
      "GET *conversations/c1/messages*": {
        status: 200,
        body: {
          messages: [
            {
              id: "m-user-1",
              role: "user",
              content: "Continue refactoring the settings page.",
              createdAt: 1700000001000,
            },
            {
              id: "m-switch-1",
              role: "system",
              content: JSON.stringify({
                kind: "account_switched",
                machineId: "m1",
                machineName: "Office Mac mini",
                vendor: "claude",
                fromLabel: "alice.developer@gmail.com",
                toLabel: "bob.engineer@company.io",
                automatic: true,
                moved: 0,
                summary: "### 切号说明\n- 主账号触发 **5h 限额**，已自动切至备用账号。",
                recap: {
                  windowHours: 5,
                  totalTokens: 184200,
                  consumerCount: 2,
                  accounts: [],
                  topConsumers: [
                    { kind: "task", id: "t1", title: "Refactor settings", totalTokens: 120000, sharePercent: 65 },
                  ],
                },
              }),
              createdAt: 1700000002000,
            },
            {
              id: "m-compact-1",
              role: "system",
              content: JSON.stringify({
                kind: "compaction",
                firstKept: "m-user-1",
                entries: 18,
                boundaryAt: 1700000003000,
              }),
              createdAt: 1700000003000,
            },
            {
              id: "m-asst-1",
              role: "assistant",
              content: "Continuing seamlessly on the new account.",
              createdAt: 1700000004000,
            },
          ],
        },
      },
      "GET *api/teams/team-demo/chief/threads/c1/compactions/m-compact-1": {
        status: 200,
        body: {
          markerId: "m-compact-1",
          empty: false,
          summary: {
            lead: "已完成账号策略与摘要卡片设计对齐。",
            decisions: ["设置页多账号策略统一使用 MenuButton"],
            tasks: [{ todoId: "t1", title: "统一摘要卡片", phase: "running", note: "进行中" }],
            pending: ["补充 macOS 与 iOS 视觉验收"],
            narrative: [],
            clues: [],
            source: "model",
            generatedAt: 1700000003000,
            messageCount: 18,
          },
        },
      },
    },
  });
  await app.waitFor("account-switched-m-switch-1");
  return app;
}

test("renders full email addresses without current-session noise and expands unified Markdown summary cards", async () => {
  const app = await openThreadWithDividers();
  await app.waitFor("account-switched-m-switch-1");
  await app.waitFor("compaction-divider-m-compact-1");

  const collapsedText = app.texts().join(" ");
  expect(collapsedText).toContain("已切换账号");
  expect(collapsedText).not.toContain("alice.developer@gmail.com");
  expect(collapsedText).not.toContain("仅当前会话");
  expect(collapsedText).toContain("上下文已压缩");

  await app.press("recap-toggle-m-switch-1");
  await app.waitFor("summary-card-m-switch-1");
  await app.waitFor("summary-markdown-m-switch-1");
  await app.waitFor("summary-copy-m-switch-1");
  await app.waitFor("recap-open-usage-m-switch-1");
  expect(app.texts().join(" ")).toContain("bob.engineer@company.io");
  expect(app.texts().join(" ")).toContain("5h 已用");

  await app.press("compaction-toggle-m-compact-1");
  await app.waitFor("summary-card-m-compact-1");
  await app.waitFor("summary-markdown-m-compact-1");
  await app.waitUntil(() => app.texts().join(" ").includes("已压缩 18 条消息"));
  await app.screenshot("dist/nsh-screenshots/7786-04-summary-cards-expanded.png").catch(() => undefined);
});
