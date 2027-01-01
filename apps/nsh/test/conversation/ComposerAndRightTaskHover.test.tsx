import { mkdir, writeFile } from "fs/promises";
import { homedir } from "os";
import process from "process";
import { expect, type OpenOptions, test, type StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";

type Network = Exclude<OpenOptions["network"], undefined | string>;

const NOW = Date.now();

const SHOT_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 240" width="320" height="240">
  <rect width="320" height="240" rx="16" fill="#eef2ff"/>
  <rect x="20" y="20" width="280" height="200" rx="12" fill="#ffffff" stroke="#c7d2fe" stroke-width="2"/>
  <circle cx="96" cy="112" r="34" fill="#4f46e5" opacity="0.18"/>
  <circle cx="96" cy="112" r="18" fill="#4f46e5"/>
  <rect x="148" y="88" width="124" height="14" rx="7" fill="#312e81" opacity="0.85"/>
  <rect x="148" y="114" width="96" height="10" rx="5" fill="#6366f1" opacity="0.5"/>
  <rect x="148" y="136" width="112" height="10" rx="5" fill="#94a3b8" opacity="0.45"/>
</svg>`;

const sse = (): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
});

const rec = (sessionId: string, seq: number, kind: string, payload: Record<string, unknown>) => ({
  sessionId,
  seq,
  kind,
  ts: NOW + seq * 1_000,
  payload,
});

function makePngBytes(): Uint8Array {
  // Valid 2x2 RGBA PNG
  return Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x72, 0xb6, 0x0d,
    0x24, 0x00, 0x00, 0x00, 0x19, 0x49, 0x44, 0x41,
    0x54, 0x78, 0x9c, 0x62, 0x74, 0x76, 0xfe, 0xff,
    0x47, 0x88, 0xe1, 0x7f, 0x0c, 0x86, 0x01, 0x95,
    0x18, 0x10, 0x00, 0x00, 0x00, 0xff, 0xff, 0x03,
    0x00, 0x2f, 0x6b, 0x06, 0x88, 0xd4, 0x8e, 0xb9,
    0x9b, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
    0x44, 0xae, 0x42, 0x60, 0x82,
  ]);
}

function bootstrapBody() {
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
    projects: [{ id: "p1", name: "cairn", icon: "cloud", color: "rose", baseBranch: "main" }],
    machines: [
      {
        id: "m1",
        name: "studio-mac-mini",
        online: true,
        capabilities: { osPlatform: "darwin", arch: "arm64", computerName: "Mac mini" },
      },
    ],
    chiefThreads: [{ id: "coord-1", projectId: null, title: "Coordinator" }],
    coordinatorChief: {
      threadId: "coord-1",
      chief: {
        conversationId: "coord-1",
        context: { tokens: 42800, contextWindow: 200000 },
        conversationModel: {
          choice: { provider: "anthropic", modelId: "claude-sonnet-5-5", thinkingLevel: "high" },
        },
      },
    },
    routingSettings: {
      rules: [
        {
          use: "coordinator",
          provider: "anthropic",
          modelId: "claude-sonnet-5-5",
          thinkingLevel: "high",
          machineId: null,
          updatedAt: 50,
        },
      ],
      ruleIssues: [],
    },
    modelSources: {
      sources: [
        {
          provider: "anthropic",
          providerLabel: "Anthropic",
          runnable: true,
          models: [
            {
              id: "claude-sonnet-5-5",
              name: "Claude Sonnet 5.5",
              thinkingLevels: ["low", "medium", "high"],
            },
          ],
        },
        {
          provider: "antigravity",
          runtime: "antigravity",
          label: "Antigravity",
          providerLabel: "Antigravity",
          runnable: true,
          models: [
            {
              id: "gemini-pro-orchestrator-neon",
              name: "Orchestrator (Neon)",
              thinkingLevels: ["medium", "high"],
            },
          ],
        },
      ],
    },
    providers: {
      providers: [
        {
          id: "anthropic",
          providerId: "anthropic",
          label: "Anthropic",
          models: [{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" }],
        },
        {
          id: "antigravity",
          providerId: "antigravity",
          label: "Antigravity",
          models: [{ id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" }],
        },
      ],
    },
    todos: [
      {
        id: "todo-pro",
        projectId: "p1",
        title: "排查派单账号选择权重",
        spec: "核对账号池打分逻辑与冷却锁",
        phase: "building",
        section: "working",
        seqNum: 1,
        oarSessionId: "oar-pro",
        lastRunAt: NOW - 15 * 60_000,
        phaseAt: NOW - 15 * 60_000,
        execution: {
          runtime: "antigravity",
          provider: "antigravity",
          modelId: "gemini-pro-orchestrator-neon",
          machineId: "m1",
          accountId: "acct-pro",
          accountIdentity: "alice@example.com",
          accountPlan: "Google AI Pro",
        },
      },
      {
        id: "todo-second",
        projectId: "p1",
        title: "执行环境检测与主页响应式清理",
        spec: "整理首页布局回归项",
        phase: "building",
        section: "working",
        seqNum: 2,
        oarSessionId: "oar-second",
        lastRunAt: NOW - 40 * 60_000,
        phaseAt: NOW - 40 * 60_000,
        execution: {
          runtime: "antigravity",
          provider: "antigravity",
          modelId: "gemini-pro-orchestrator-neon",
          machineId: "m1",
          accountId: "acct-ultra",
          accountIdentity: "alex.ultra@example.com",
          accountPlan: "Google AI Ultra",
        },
      },
    ],
  };
}

interface AuditEntry {
  surface: string;
  control: string;
  testID: string;
  action: string;
  result: string;
}

async function waitForMenu(app: Awaited<ReturnType<typeof open>>, timeoutMs = 1000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (app.menu() !== null) return true;
    await app.wait(50);
  }
  return false;
}

async function waitForShows(app: Awaited<ReturnType<typeof open>>, pred: () => boolean, timeoutMs = 1200): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (pred()) return true;
    await app.wait(50);
  }
  return false;
}

test("composer stays two rows when typing short text, pending images copy on right click, and right-panel tasks show hover cards", async () => {
  const pngPath = `${homedir()}/composer-shot.png`;
  const taskPngPath = `${homedir()}/task-shot.png`;
  const txtPath = `${homedir()}/notes.txt`;
  await writeFile(pngPath, makePngBytes());
  await writeFile(taskPngPath, makePngBytes());
  await writeFile(txtPath, "draft notes");

  const shotDir =
    (typeof process !== "undefined" ? process.env?.CAIRN_SHOT_DIR?.trim() : "") ||
    (typeof process !== "undefined" ? process.env?.NSH_SHOT_DIR?.trim() : "") ||
    "dist/nsh-screenshots";

  let uploadSeq = 0;
  let attachmentFetches = 0;
  const failures: string[] = [];
  const audit: AuditEntry[] = [];

  const network: Network = {
    "GET *api/bootstrap": { status: 200, body: bootstrapBody() },
    "GET *api/todos/*": { status: 200, body: {} },
    "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
    "GET *api/conversations/*/stream*": sse(),
    "GET *api/conversations/*/messages*": {
      status: 200,
      body: {
        messages: [
          { id: "m1", role: "user", content: "检查一下输入框与右侧任务悬浮体验", createdAt: NOW },
          { id: "m2", role: "assistant", content: "已在三栏模式下加载两个任务标签，可以直接复现并核对。", createdAt: NOW + 1_000 },
        ],
      },
    },
    "GET *api/oar/sessions/oar-pro/records*": {
      status: 200,
      body: {
        records: [
          rec("oar-pro", 1, "user", { text: "核对账号池打分逻辑与冷却锁" }),
          rec("oar-pro", 2, "assistant", { text: "已完成打分权重实测，等待确认修复方案。" }),
        ],
        hasMore: false,
        nextCursor: null,
      },
    },
    "GET *api/oar/sessions/oar-second/records*": {
      status: 200,
      body: {
        records: [
          rec("oar-second", 1, "user", { text: "整理首页布局回归项" }),
          rec("oar-second", 2, "assistant", { text: "已定位响应式宽度断点与图片菜单遗漏。" }),
        ],
        hasMore: false,
        nextCursor: null,
      },
    },
    "GET *api/oar/sessions/oar-pro": {
      status: 200,
      body: { session: { id: "oar-pro", runtime: "antigravity", status: "running", queuedInputs: [] } },
    },
    "GET *api/oar/sessions/oar-second": {
      status: 200,
      body: { session: { id: "oar-second", runtime: "antigravity", status: "running", queuedInputs: [] } },
    },
    "GET *api/oar/sessions?*": { status: 200, body: { sessions: [] } },
    "POST *api/uploads/grant": () => {
      uploadSeq += 1;
      return {
        status: 200,
        body: { uploadUrl: "/up", grant: "g", key: `team-demo/up-${uploadSeq}.bin`, attachmentId: `att-${uploadSeq}` },
      };
    },
    "POST *up/upload": { status: 200, body: {} },
    "GET *api/attachments/*/artifact": { status: 404, body: {} },
    "GET *api/attachments/*": () => {
      attachmentFetches += 1;
      return { status: 200, headers: { "content-type": "image/svg+xml" }, body: SHOT_SVG };
    },
    "GET *api/events*": sse(),
    "GET *api/oar/sessions/*/events*": sse(),
  };

  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1200,
    height: 820,
    localeSettings: { languages: ["zh-CN"] },
    storage: {
      [STORAGE_KEYS.APPEARANCE]: "light",
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "tok", source: "remote" }),
    },
    network,
  });

  await app.waitFor("composer-input");
  await app.waitFor("worker-row-todo-pro");
  await app.waitFor("worker-row-todo-second");

  // Open two right-panel task tabs so the 3-column layout narrows the center pane.
  await app.press("worker-row-todo-pro");
  await app.waitFor("right-task-tab-todo-pro");
  await app.press("worker-row-todo-second");
  await app.waitFor("right-task-tab-todo-second");
  await app.wait(300);

  // Step A: Bug 1 - Composer must not shrink from two rows to one row after typing short text.
  const emptyBox = app.layout("composer-bar");
  const emptyHeight = Math.round(emptyBox?.height ?? 0);
  await captureStep(app, "01-composer-empty", { label: "空输入框两行初始态" });
  audit.push({
    surface: "主输入框",
    control: "空态高度",
    testID: "composer-bar",
    action: "打开右侧双任务标签后测量",
    result: `height=${emptyHeight}px`,
  });

  await app.type("composer-input", "这里还有 bug");
  await app.wait(250);
  const typedHeight = Math.round(app.layout("composer-bar")?.height ?? 0);
  await captureStep(app, "02-composer-typed", { label: "输入短文本后高度保持" });
  audit.push({
    surface: "主输入框",
    control: "输入后高度",
    testID: "composer-input",
    action: "输入“这里还有 bug”",
    result: `height=${typedHeight}px (empty=${emptyHeight}px)`,
  });

  if (!(emptyHeight > 60)) {
    failures.push(`expected 3-column empty composer to start as two rows (>60px), got ${emptyHeight}px`);
  }
  if (!(typedHeight >= emptyHeight - 2 && typedHeight > 60)) {
    failures.push(`composer shrank after typing short text: empty=${emptyHeight}px, typed=${typedHeight}px`);
  }

  // Step B: Bug 2 - Right-clicking pending image inside composer opens Copy Image menu and shows toast.
  await app.clear("composer-input");
  await app.dropFiles("conversation-pane", [`file://${pngPath}`, `file://${txtPath}`]);
  await app.waitFor("查看 composer-shot.png");
  await app.waitFor("查看 notes.txt");
  await waitForShows(app, () => attachmentFetches >= 1, 2000);
  await app.wait(250);

  await app.rightClick("查看 notes.txt");
  await app.wait(300);
  const txtMenu = app.menu();
  if (txtMenu !== null) {
    failures.push("non-image pending file unexpectedly opened image context menu");
    await app.keyboard.press("escape");
    await waitForShows(app, () => app.menu() === null, 500);
  }
  audit.push({
    surface: "主输入框待发附件",
    control: "文本文件右键",
    testID: "pending-notes.txt",
    action: "右键点击 notes.txt",
    result: txtMenu === null ? "无菜单（符合预期）" : "误弹菜单",
  });

  await app.rightClick("查看 composer-shot.png");
  const mainImgMenuOpened = await waitForMenu(app, 1000);
  if (!mainImgMenuOpened) {
    failures.push("right-clicking pending image in main composer did not open context menu");
    audit.push({
      surface: "主输入框待发附件",
      control: "图片右键复制",
      testID: "pending-composer-shot.png",
      action: "右键点击 composer-shot.png",
      result: "未弹出右键菜单",
    });
    await captureStep(app, "03-composer-image-copy", { label: "主输入框图片右键结果" });
  } else {
    const items = app.menu() ?? [];
    const hasCopyLabel = items.some((item) => item.label === "复制图片");
    if (!hasCopyLabel) {
      failures.push(`main composer image menu missing 复制图片: ${JSON.stringify(items)}`);
      await app.keyboard.press("escape");
      await waitForShows(app, () => app.menu() === null, 500);
    } else {
      await app.chooseMenuItem("复制图片");
      const closed = await waitForShows(app, () => app.menu() === null, 800);
      if (!closed) await app.keyboard.press("escape");
      const copiedToast = await waitForShows(app, () => app.texts().some((line) => line === "已复制"), 1500);
      if (!copiedToast) failures.push("main composer Copy image did not show 已复制 toast");
      audit.push({
        surface: "主输入框待发附件",
        control: "图片右键复制",
        testID: "pending-composer-shot.png",
        action: "右键 -> 复制图片",
        result: copiedToast ? "弹出复制图片并显示已复制提示" : "未出现已复制提示",
      });
    }
    await captureStep(app, "03-composer-image-copy", { label: "主输入框图片右键复制后提示" });
  }

  // Also verify pending image copy in right-panel TaskThreadTab composer.
  await app.waitFor("task-thread-tab-todo-second");
  await app.dropFiles("task-thread-tab-todo-second", [`file://${taskPngPath}`]);
  await waitForShows(app, () => app.shows("task-pending-attachments-todo-second"), 2000);
  await app.waitFor("查看 task-shot.png");
  await waitForShows(app, () => attachmentFetches >= 2, 2000);
  await app.wait(250);
  await app.rightClick("查看 task-shot.png");
  const taskImgMenuOpened = await waitForMenu(app, 1000);
  if (!taskImgMenuOpened) {
    failures.push("right-clicking pending image in task composer did not open context menu");
    audit.push({
      surface: "右侧任务输入框",
      control: "图片右键复制",
      testID: "pending-task-shot.png",
      action: "右键点击 task-shot.png",
      result: "未弹出右键菜单",
    });
  } else {
    const taskItems = app.menu() ?? [];
    const taskHasCopy = taskItems.some((item) => item.label === "复制图片");
    if (!taskHasCopy) {
      failures.push(`task composer image menu missing 复制图片: ${JSON.stringify(taskItems)}`);
      await app.keyboard.press("escape");
      await waitForShows(app, () => app.menu() === null, 500);
    } else {
      await app.chooseMenuItem("复制图片");
      const taskClosed = await waitForShows(app, () => app.menu() === null, 800);
      if (!taskClosed) await app.keyboard.press("escape");
      const taskCopied = await waitForShows(app, () => app.texts().some((line) => line === "已复制"), 1500);
      if (!taskCopied) failures.push("task composer Copy image did not show 已复制 toast");
      await app.wait(500);
      audit.push({
        surface: "右侧任务输入框",
        control: "图片右键复制",
        testID: "pending-task-shot.png",
        action: "右键 -> 复制图片",
        result: taskCopied ? "弹出复制图片并显示已复制提示" : "未出现已复制提示",
      });
    }
  }

  // Step C: Bug 3 - Right-panel task tab pill and TasksTab rows show EntityHover cards.
  // First press the inactive tab to confirm switching works before hovering it,
  // because hovering first opens the tooltip window.
  await app.press("right-task-tab-todo-pro");
  const switchedToPro = await waitForShows(app, () => app.shows("task-thread-tab-todo-pro"), 2000);
  if (!switchedToPro) {
    failures.push("pressing right-task-tab-todo-pro did not activate task-thread-tab-todo-pro");
  }
  await app.wait(250);
  audit.push({
    surface: "右侧任务会话",
    control: "任务标签切换",
    testID: "right-task-tab-todo-pro",
    action: "点击切换到排查派单账号选择权重标签",
    result: switchedToPro ? "成功切换并渲染任务会话" : "未切换（请排查 onPressDown / EntityHover）",
  });

  await app.hover("right-task-tab-todo-pro");
  const tabHoverShown = await waitForShows(
    app,
    () =>
      app.shows("hover-todo") &&
      app.shows("hover-todo-model-tag") &&
      app.shows("hover-todo-account-row"),
    1400,
  );
  const tabWidth = Math.round(app.layout("right-task-tab-todo-pro")?.width ?? 0);
  if (!tabHoverShown) {
    failures.push("hovering right-panel task tab pill did not show EntityHover card");
  } else {
    const texts = app.texts();
    for (const expectedText of ["排查派单账号选择权重", "Orchestrator (Neon)", "alice@example.com", "AI Pro"]) {
      if (!texts.some((line) => line.includes(expectedText))) {
        failures.push(`right-tab hover card missing expected text: ${expectedText}`);
      }
    }
    if (tabWidth < 40) {
      failures.push(`right-task-tab-todo-pro collapsed unexpectedly: width=${tabWidth}px`);
    }
  }
  await captureStep(app, "04-right-tab-task-hover", { label: "右侧任务标签悬停卡" });
  audit.push({
    surface: "右侧顶栏任务标签",
    control: "任务标签悬停",
    testID: "right-task-tab-todo-pro",
    action: "hover 1.4s",
    result: tabHoverShown ? `弹出完整任务悬浮卡 (width=${tabWidth}px)` : "未弹出悬浮卡",
  });

  // Also test the case where the user hovers an inactive tab first and THEN presses it.
  await app.hover("right-task-tab-todo-second");
  await waitForShows(app, () => app.shows("hover-todo"), 1200);
  await app.press("right-task-tab-todo-second");
  const switchedBack = await waitForShows(app, () => app.shows("task-thread-tab-todo-second"), 1500);
  if (!switchedBack) {
    failures.push("pressing hovered right-task-tab-todo-second did not switch tab");
  }
  audit.push({
    surface: "右侧顶栏任务标签",
    control: "悬浮态下切换标签",
    testID: "right-task-tab-todo-second",
    action: "hover 后点击切换",
    result: switchedBack ? "成功切回第二个任务" : "悬浮窗阻挡了点击切换",
  });

  // Move mouse away, switch to RightPanel TasksTab, hover task row.
  await app.hover("composer-bar");
  await app.wait(150);
  await app.keyboard.press("alt+shift+mod+t");
  await app.waitFor("tasks-tab");
  await app.waitFor("task-row-todo-pro");
  await app.hover("task-row-todo-pro");
  const rowHoverShown = await waitForShows(
    app,
    () => app.shows("hover-todo") && app.shows("hover-todo-model-tag"),
    1400,
  );
  if (!rowHoverShown) {
    failures.push("hovering right-panel TasksTab row did not show EntityHover card");
  }
  await captureStep(app, "05-right-tasks-tab-hover", { label: "右侧任务列表行悬停卡" });
  audit.push({
    surface: "右侧任务列表标签页",
    control: "任务行悬停",
    testID: "task-row-todo-pro",
    action: "hover 1.4s",
    result: rowHoverShown ? "弹出完整任务悬浮卡" : "未弹出悬浮卡",
  });

  await mkdir(shotDir, { recursive: true }).catch(() => undefined);
  await writeFile(`${shotDir}/button-audit.json`, JSON.stringify(audit, null, 2)).catch(
    () => undefined,
  );
  expect(failures).toEqual([]);
});
