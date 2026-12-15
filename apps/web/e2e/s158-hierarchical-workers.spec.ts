import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, type APIRequestContext, type Page, test } from '@playwright/test';
import { bootLiveServer, type LiveServer } from './live-server';

test.describe.configure({ mode: 'serial' });

const GATE_TOKEN = 'cairn-s158-e2e-token-0123456789abcdef';
const SHOT_DIR = process.env.S158_SHOT_DIR ?? '';
const WORKER_ID = 's158-worker-main';
const HELPER_SHARED_ID = 's158-helper-codex-shared';
const HELPER_OWN_ID = 's158-helper-opencode-own';
const HELPER_DONE_ID = 's158-helper-pi-done';
const TODO_ID = 's158-todo-worker';
const TODO_TITLE = '修复多执行机助手面板与级联停止';

async function issuePairingCode(request: APIRequestContext, base: string): Promise<string> {
  const res = await request.post(`${base}/api/remote/pairing`, {
    headers: { authorization: `Bearer ${GATE_TOKEN}` },
  });
  expect(res.status()).toBe(201);
  return ((await res.json()) as { code: string }).code;
}

async function environmentId(request: APIRequestContext, base: string): Promise<string> {
  const res = await request.get(`${base}/api/remote/descriptor`);
  expect(res.status()).toBe(200);
  return ((await res.json()) as { environmentId: string }).environmentId;
}

async function authenticatePage(
  page: Page,
  request: APIRequestContext,
  base: string,
): Promise<void> {
  const [code, env] = await Promise.all([
    issuePairingCode(request, base),
    environmentId(request, base),
  ]);
  await page.goto(`${base}/app#pair=${encodeURIComponent(code)}&env=${encodeURIComponent(env)}`);
  await expect(page.getByTestId('home-c')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Sign in to Cairn')).toHaveCount(0);
}

function writeJsonl(filePath: string, records: readonly Record<string, unknown>[]): void {
  writeFileSync(
    filePath,
    `${records.map((r) => JSON.stringify({ v: 1, ...r })).join('\n')}\n`,
    'utf8',
  );
}

async function seedHierarchicalStack(
  server: LiveServer,
  request: APIRequestContext,
): Promise<{ teamId: string; projectId: string }> {
  const headers = {
    authorization: `Bearer ${GATE_TOKEN}`,
    'content-type': 'application/json',
  };
  const teamsRes = await request.get(`${server.base}/api/teams`, { headers });
  expect(teamsRes.status()).toBe(200);
  const teams = (await teamsRes.json()) as { id: string }[];
  const teamId = teams[0]?.id;
  expect(teamId).toBeTruthy();

  const providerRes = await request.post(`${server.base}/api/teams/${teamId}/providers`, {
    headers,
    data: {
      providerId: 's158-relay',
      label: 's158 relay',
      baseUrl: 'http://127.0.0.1:9/v1',
      api: 'openai-completions',
      models: [{ id: 's158-model', name: 's158-model' }],
    },
  });
  expect(providerRes.status()).toBe(201);

  const projectRes = await request.post(`${server.base}/api/projects`, {
    headers,
    data: { name: 'Cairn Core' },
  });
  expect(projectRes.status()).toBe(201);
  const project = (await projectRes.json()) as { id: string };

  const now = Date.now();
  const dbPath = join(server.home, 'server', 'server.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(
      `INSERT OR REPLACE INTO routing_rule
        (id, teamId, use, provider, modelId, thinkingLevel, machineId, requiredCapabilities, seededFromAgentId, createdAt, updatedAt)
       VALUES (?, ?, 'coordinator', 's158-relay', 's158-model', NULL, NULL, NULL, NULL, ?, ?)`,
    ).run('s158-coord-rule', teamId, now, now);

    const machineId = 's158-machine-1';
    db.prepare(
      `INSERT OR REPLACE INTO machine
        (id, teamId, name, online, tokenHash, apiKeyId, latestCliVersion, kind, claudeCodeReport,
         claudeRateLimits, lastSeenAt, capabilities, hostKey, devicePublicKey, retiredAt)
       VALUES (?, ?, 'tw-dev', 1, NULL, NULL, '0.1.0', 'remote', NULL, NULL, ?, NULL, 's158-host', NULL, NULL)`,
    ).run(machineId, teamId, now);

    const insertSession = db.prepare(
      `INSERT INTO session
        (id, teamId, kind, runtime, runtimeSessionId, machineId, projectId,
         parent_chief_thread_id, parent_session_id, workspace_mode, shared_write, queued_at,
         dispatchClientMessageId, status, runEpoch, nextGlobalSeq, epochCursors,
         checkpointEveryRecords, disposeAfterIdleMs, dispatchLossCount, createdAt, updatedAt, closedAt, ship)
       VALUES
        (?, ?, ?, ?, NULL, ?, ?,
         NULL, ?, ?, 0, NULL,
         NULL, ?, 1, ?, '{}',
         1000, NULL, 0, ?, ?, ?, NULL)`,
    );
    insertSession.run(
      WORKER_ID,
      teamId,
      'worker',
      'claude',
      machineId,
      project.id,
      null,
      null,
      'active',
      5,
      now - 180_000,
      now - 10_000,
      null,
    );
    insertSession.run(
      HELPER_SHARED_ID,
      teamId,
      'helper',
      'codex',
      machineId,
      project.id,
      WORKER_ID,
      'shared',
      'active',
      3,
      now - 120_000,
      now - 8_000,
      null,
    );
    insertSession.run(
      HELPER_OWN_ID,
      teamId,
      'helper',
      'opencode',
      machineId,
      project.id,
      WORKER_ID,
      'own',
      'active',
      3,
      now - 90_000,
      now - 5_000,
      null,
    );
    insertSession.run(
      HELPER_DONE_ID,
      teamId,
      'helper',
      'pi',
      machineId,
      project.id,
      WORKER_ID,
      'own',
      'completed',
      3,
      now - 150_000,
      now - 40_000,
      now - 40_000,
    );

    db.prepare(
      `INSERT INTO todo
        (id, teamId, projectId, title, spec, correctionRequired, phase, phaseAt, archivedAt,
         seqNum, orderIndex, routeOverride, latestBuildId, lastRunAt, hasChanges, hasPlan,
         sourceTodo, blockedBy, v, createdBy, ownerId, turnOrigin, sourceBuildId, sourceKind,
         sourceRef, issueState, supersededBy, output, decisions, lastNotifiedOwner,
         lastNotifiedWork, coordinatorTurn, userSpecAttachmentIds, userMessageAttachmentIds, request)
       VALUES
        (?, ?, ?, ?, '', 0, 'building', ?, NULL,
         101, 1, NULL, ?, ?, 0, 0,
         NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL,
         NULL, NULL, NULL, 'code', '[]', 'none',
         '', NULL, '[]', '[]', NULL)`,
    ).run(TODO_ID, teamId, project.id, TODO_TITLE, now - 10_000, WORKER_ID, now - 10_000);
  } finally {
    db.close();
  }

  const streamsDir = join(server.home, 'streams');
  mkdirSync(streamsDir, { recursive: true });
  writeJsonl(join(streamsDir, `${WORKER_ID}.jsonl`), [
    {
      sessionId: WORKER_ID,
      runEpoch: 1,
      oarSeq: 1,
      globalSeq: 1,
      at: now - 170_000,
      kind: 'user',
      payload: {
        agentPath: [],
        text: '请排查任务侧栏与助手级联停止链路，并调用共享/独立助手分别验证。',
      },
    },
    {
      sessionId: WORKER_ID,
      runEpoch: 1,
      oarSeq: 2,
      globalSeq: 2,
      at: now - 150_000,
      kind: 'tool',
      payload: {
        agentPath: ['Explore'],
        callId: 'native-explore-1',
        name: 'grep',
        title: 'grep apps/web/src/oar',
        text: '扫描 Worker 与 Helper 视图组件路径',
        status: 'ok',
      },
    },
    {
      sessionId: WORKER_ID,
      runEpoch: 1,
      oarSeq: 3,
      globalSeq: 3,
      at: now - 130_000,
      kind: 'assistant',
      payload: {
        agentPath: [],
        messageId: 'w-msg-1',
        text: '已分派 Codex（共享）只读检查与 OpenCode（独立）分支验证，等待助手回报。',
      },
    },
  ]);
  writeJsonl(join(streamsDir, `${HELPER_SHARED_ID}.jsonl`), [
    {
      sessionId: HELPER_SHARED_ID,
      runEpoch: 1,
      oarSeq: 1,
      globalSeq: 1,
      at: now - 115_000,
      kind: 'user',
      payload: { agentPath: [], text: '只读核查 tasks-panel 与 worker-helpers-bar 的状态映射。' },
    },
    {
      sessionId: HELPER_SHARED_ID,
      runEpoch: 1,
      oarSeq: 2,
      globalSeq: 2,
      at: now - 100_000,
      kind: 'assistant',
      payload: {
        agentPath: [],
        messageId: 'h1-msg-1',
        text: '正在共享工作区只读核对 `HelperSubRows` 与 `WorkerHelpersBar` 渲染状态。',
      },
    },
  ]);
  writeJsonl(join(streamsDir, `${HELPER_OWN_ID}.jsonl`), [
    {
      sessionId: HELPER_OWN_ID,
      runEpoch: 1,
      oarSeq: 1,
      globalSeq: 1,
      at: now - 85_000,
      kind: 'user',
      payload: { agentPath: [], text: '在独立工作树验证停止级联与移动端 390px 布局。' },
    },
    {
      sessionId: HELPER_OWN_ID,
      runEpoch: 1,
      oarSeq: 2,
      globalSeq: 2,
      at: now - 70_000,
      kind: 'assistant',
      payload: {
        agentPath: [],
        messageId: 'h2-msg-1',
        text: '正在独立 worktree 中运行窄屏与深色模式检查。',
      },
    },
  ]);
  writeJsonl(join(streamsDir, `${HELPER_DONE_ID}.jsonl`), [
    {
      sessionId: HELPER_DONE_ID,
      runEpoch: 1,
      oarSeq: 1,
      globalSeq: 1,
      at: now - 145_000,
      kind: 'assistant',
      payload: {
        agentPath: [],
        messageId: 'h3-msg-1',
        text: '已完成词表与 i18n 文案核对。',
      },
    },
    {
      sessionId: HELPER_DONE_ID,
      runEpoch: 1,
      oarSeq: 2,
      globalSeq: 2,
      at: now - 40_000,
      kind: 'lifecycle',
      payload: { event: 'turn_completed' },
    },
  ]);

  return { teamId: teamId!, projectId: project.id };
}

async function setTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate((next) => {
    window.localStorage.setItem('cairn-theme', next);
    const root = document.documentElement;
    root.style.colorScheme = next;
    root.classList.toggle('light', next === 'light');
    root.dataset.theme = next;
  }, theme);
  await page.waitForTimeout(150);
}

async function maybeShoot(page: Page, filename: string): Promise<void> {
  if (!SHOT_DIR) return;
  mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: join(SHOT_DIR, filename), fullPage: false });
}

async function ensureTasksDrawerOpen(page: Page, viewportWidth: number): Promise<void> {
  const toggle = page.getByTestId('task-helper-toggle');
  if (await toggle.isVisible().catch(() => false)) return;
  if (viewportWidth < 640) {
    const mobileTab = page.getByRole('tab', { name: /详情/ });
    if (await mobileTab.isVisible().catch(() => false)) {
      await mobileTab.click();
    }
  } else {
    const drawerTab = page.getByTestId('drawer-tab-tasks');
    if (await drawerTab.isVisible().catch(() => false)) {
      await drawerTab.click();
    } else {
      const openBtn = page.getByRole('button', { name: /任务|详情|面板/ }).first();
      if (await openBtn.isVisible().catch(() => false)) {
        await openBtn.click();
      }
    }
  }
}

let server: LiveServer;

test.beforeAll(async () => {
  server = await bootLiveServer(GATE_TOKEN);
});

test.afterAll(async () => {
  await server?.dispose();
});

test.use({ timezoneId: 'Asia/Shanghai', locale: 'zh-CN' });

test('P4 authenticated E2E: renders sidebar helpers, worker bar + native subagents, helper view, screenshots (1440/390 light/dark), and real single-helper + cascade stop', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await seedHierarchicalStack(server, request);
  const helpersCheck = await request.get(`${server.base}/api/oar/sessions?kind=helper&limit=200`, {
    headers: { authorization: `Bearer ${GATE_TOKEN}` },
  });
  const helpersCheckText = await helpersCheck.text();
  expect(helpersCheck.status(), helpersCheckText).toBe(200);
  expect((JSON.parse(helpersCheckText) as { sessions: unknown[] }).sessions).toHaveLength(3);
  const oarResponses: string[] = [];
  page.on('response', (resp) => {
    if (resp.url().includes('/api/oar/sessions')) {
      oarResponses.push(`${resp.status()} ${resp.url()}`);
    }
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await authenticatePage(page, request, server.base);
  await expect.poll(() => oarResponses.length, { timeout: 10_000 }).toBeGreaterThan(0);

  await ensureTasksDrawerOpen(page, 1440);
  const helperToggle = page.getByTestId('task-helper-toggle');
  await expect(helperToggle).toBeVisible({ timeout: 15_000 });
  await expect(helperToggle).toContainText('助手 3');
  await expect(helperToggle.locator('[data-slot="helper-check-count"]')).toHaveCount(2);
  await helperToggle.click();

  const helperList = page.getByTestId('task-helper-list');
  await expect(helperList).toBeVisible();
  const sharedRow = helperList.locator(`[data-helper-id="${HELPER_SHARED_ID}"]`);
  const ownRow = helperList.locator(`[data-helper-id="${HELPER_OWN_ID}"]`);
  await expect(sharedRow).toBeVisible();
  await expect(sharedRow).toContainText('Codex');
  await expect(sharedRow).toHaveAccessibleName('Codex · 共享 · 运行中');
  await expect(ownRow).toBeVisible();
  await expect(ownRow).toContainText('OpenCode');
  await expect(ownRow).toHaveAccessibleName('OpenCode · 独立 · 运行中');
  const frame = page.locator('[data-slot="task-row-frame"]').filter({ hasText: TODO_TITLE });
  await frame.locator('[data-slot="task-row-title"]').hover();
  const frameSkin = await frame.evaluate((node) => {
    const style = getComputedStyle(node);
    return { radius: style.borderTopLeftRadius, background: style.backgroundColor };
  });
  expect(frameSkin).toEqual({ radius: '0px', background: 'rgba(0, 0, 0, 0)' });

  const codexImg = sharedRow.locator('img[data-slot="runtime-brand-icon"]');
  await expect(codexImg).toHaveAttribute('src', /^data:image\/svg\+xml,/);
  const lightIconSrc = await codexImg.getAttribute('src');

  await expect(page.getByTestId('task-helper-completed-toggle')).toHaveCount(0);
  await expect(helperList.locator('[data-slot="helper-check-row"]').last()).toHaveAttribute(
    'data-helper-id',
    HELPER_DONE_ID,
  );

  await setTheme(page, 'light');
  await maybeShoot(page, 'a-sidebar-1440-light.png');
  await setTheme(page, 'dark');
  const darkIconSrc = await codexImg.getAttribute('src');
  expect(darkIconSrc).toMatch(/^data:image\/svg\+xml,/);
  await maybeShoot(page, 'a-sidebar-1440-dark.png');

  await page.setViewportSize({ width: 390, height: 844 });
  await ensureTasksDrawerOpen(page, 390);
  await expect(helperToggle).toBeVisible();
  if ((await helperToggle.getAttribute('aria-expanded')) !== 'true') {
    await helperToggle.click();
  }
  await expect(sharedRow).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
  ).toBe(true);
  await maybeShoot(page, 'a-sidebar-390-dark.png');
  await setTheme(page, 'light');
  await maybeShoot(page, 'a-sidebar-390-light.png');

  await page.setViewportSize({ width: 1440, height: 900 });
  await ensureTasksDrawerOpen(page, 1440);
  await page.locator('[data-slot="task-row"]', { hasText: TODO_TITLE }).first().click();
  const taskView = page.getByTestId('task-stream-view');
  await expect(taskView).toBeVisible({ timeout: 15_000 });
  const helpersPill = taskView.getByTestId('worker-helpers-pill');
  await expect(helpersPill).toBeVisible({ timeout: 15_000 });
  await expect(helpersPill).toContainText('助手 3');
  await expect(helpersPill).toContainText('内置子智能体 1');
  await helpersPill.click();

  const helpersPanel = taskView.getByTestId('worker-helpers-panel');
  await expect(helpersPanel).toBeVisible();
  await expect(helpersPanel.getByTestId('worker-helpers-section')).toContainText('Codex');
  await expect(helpersPanel.getByTestId('worker-helpers-section')).toContainText('OpenCode');
  await expect(helpersPanel.getByTestId('worker-helper-stop')).toHaveCount(0);
  const nativeSection = helpersPanel.getByTestId('worker-native-subagents-section');
  await expect(nativeSection).toBeVisible();
  await expect(nativeSection).toContainText('内置子智能体');
  await expect(nativeSection).toContainText('Explore');
  await expect(nativeSection.getByTestId('info-tip')).toHaveAccessibleName('只读，用量未单独拆分');
  await expect(taskView.getByTestId('task-stream-status')).toHaveCount(0);
  await expect(taskView.getByTestId('task-stream-stop')).toHaveCount(0);

  await setTheme(page, 'light');
  await maybeShoot(page, 'b-worker-1440-light.png');
  await setTheme(page, 'dark');
  await maybeShoot(page, 'b-worker-1440-dark.png');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(helpersPill).toBeVisible();
  if ((await helpersPill.getAttribute('aria-expanded')) !== 'true') {
    await helpersPill.click();
  }
  await expect(helpersPanel).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
  ).toBe(true);
  await maybeShoot(page, 'b-worker-390-dark.png');
  await setTheme(page, 'light');
  await maybeShoot(page, 'b-worker-390-light.png');

  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(helpersPill).toBeVisible();
  if ((await helpersPill.getAttribute('aria-expanded')) !== 'true') {
    await helpersPill.click();
  }
  await expect(helpersPanel).toBeVisible();
  await helpersPanel
    .locator(`[data-testid="worker-helper-open"][data-helper-id="${HELPER_SHARED_ID}"]`)
    .click();

  const helperView = page.getByTestId('helper-stream-view');
  await expect(helperView).toBeVisible({ timeout: 15_000 });
  await expect(helperView.getByTestId('helper-stream-title')).toContainText('Codex');
  await expect(helperView.getByTestId('helper-parent-link')).toContainText(`属于：${TODO_TITLE}`);
  await expect(helperView.getByTestId('helper-stream-stop')).toHaveCount(0);
  await expect(helperView.getByTestId('task-turn-stop')).toBeVisible({ timeout: 15_000 });
  await expect(helperView.getByText('从某一步重试')).toHaveCount(0);
  await expect(helperView.locator('[data-testid*="fork"]')).toHaveCount(0);

  await setTheme(page, 'light');
  await maybeShoot(page, 'c-helper-1440-light.png');
  await setTheme(page, 'dark');
  await maybeShoot(page, 'c-helper-1440-dark.png');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(helperView.getByTestId('helper-parent-link')).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
  ).toBe(true);
  await maybeShoot(page, 'c-helper-390-dark.png');
  await setTheme(page, 'light');
  await maybeShoot(page, 'c-helper-390-light.png');

  await page.setViewportSize({ width: 1440, height: 900 });
  const helperStopRespPromise = page.waitForResponse(
    (resp) =>
      resp.request().method() === 'POST' &&
      resp.url().endsWith(`/api/oar/sessions/${HELPER_SHARED_ID}/stop`),
  );
  await helperView.getByTestId('task-turn-stop').click();
  const helperStopResp = await helperStopRespPromise;
  expect(helperStopResp.status()).toBe(200);
  const helperStopBody = (await helperStopResp.json()) as {
    ok: boolean;
    aborted: boolean;
    status: string;
  };
  expect(helperStopBody).toMatchObject({ ok: true, aborted: true, status: 'interrupted' });

  {
    const db = new DatabaseSync(join(server.home, 'server', 'server.db'), { readOnly: true });
    try {
      const h1 = db.prepare('SELECT status FROM session WHERE id = ?').get(HELPER_SHARED_ID) as {
        status: string;
      };
      const h2 = db.prepare('SELECT status FROM session WHERE id = ?').get(HELPER_OWN_ID) as {
        status: string;
      };
      const w = db.prepare('SELECT status FROM session WHERE id = ?').get(WORKER_ID) as {
        status: string;
      };
      const t = db.prepare('SELECT phase FROM todo WHERE id = ?').get(TODO_ID) as {
        phase: string;
      };
      const rep = db
        .prepare('SELECT outcome FROM helper_report WHERE helper_session_id = ?')
        .get(HELPER_SHARED_ID) as { outcome: string } | undefined;
      expect(h1.status).toBe('interrupted');
      expect(h2.status).toBe('active');
      expect(w.status).toBe('active');
      expect(t.phase).toBe('building');
      expect(rep?.outcome).toBe('aborted');
    } finally {
      db.close();
    }
  }

  await helperView.getByTestId('helper-stream-back').click();
  await expect(taskView).toBeVisible();
  const workerStopBtn = taskView.getByTestId('task-turn-stop');
  await expect(workerStopBtn).toBeVisible({ timeout: 15_000 });
  const workerStopRespPromise = page.waitForResponse(
    (resp) =>
      resp.request().method() === 'POST' &&
      resp.url().endsWith(`/api/oar/sessions/${WORKER_ID}/stop`),
  );
  await workerStopBtn.click();
  const workerStopResp = await workerStopRespPromise;
  expect(workerStopResp.status()).toBe(200);
  const workerStopBody = (await workerStopResp.json()) as { ok: boolean; aborted: boolean };
  expect(workerStopBody).toMatchObject({ ok: true, aborted: true });

  {
    const db = new DatabaseSync(join(server.home, 'server', 'server.db'), { readOnly: true });
    try {
      const w = db.prepare('SELECT status FROM session WHERE id = ?').get(WORKER_ID) as {
        status: string;
      };
      const h2 = db.prepare('SELECT status FROM session WHERE id = ?').get(HELPER_OWN_ID) as {
        status: string;
      };
      const t = db.prepare('SELECT phase FROM todo WHERE id = ?').get(TODO_ID) as {
        phase: string;
      };
      expect(w.status).toBe('failed');
      expect(h2.status).not.toBe('active');
      expect(t.phase).not.toBe('building');
    } finally {
      db.close();
    }
  }

  expect(lightIconSrc).toBeTruthy();
  expect(pageErrors).toEqual([]);
});
