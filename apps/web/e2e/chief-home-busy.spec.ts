import { expect, type Page, test } from '@playwright/test';
import { evidenceShot } from './evidence';
import { verticalGap } from './helpers.js';
import { expectDraft } from './plain-field';

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

const TEAM = { id: 't1', name: '团队' };
const USER = { id: 'u1', displayName: 'ian', avatarUrl: null };
const AGENT = {
  id: 'agent-1',
  displayName: 'r5-scribe',
  description: null,
  status: 'active',
  avatarUrl: null,
  provider: 'relay-a',
  modelId: 'claude-opus',
  thinkingLevel: null,
  tools: [],
  secrets: [],
  defaultSkill: null,
  skillsAllowlist: null,
  mcpServers: [],
};
const TASK = {
  id: 'todo-1',
  teamId: 't1',
  projectId: 'proj-1',
  title: '修复看板拖拽后计数不刷新',
  spec: '',
  phase: 'todo',
  phaseAt: 0,
  seqNum: 9,
  orderIndex: 0,
  assignment: null,
  agent: null,
  latestBuildId: null,
  lastRunAt: 0,
  hasChanges: false,
  hasPlan: false,
  buildHistory: [],
  sourceTodo: null,
  v: 1,
};
const PROJECT = {
  id: 'proj-1',
  name: 'cairn',
  teamId: 't1',
  repoKind: 'hosted',
  repoName: 'cairn',
  githubRepo: null,
  localPath: null,
};

type Row = { id: string; role: string; content: unknown; createdAt: number };
type Pending = { messageId: string; state: 'steering' | 'queued' | 'held' };
type Outage = {
  reason: 'quota' | 'capacity' | 'subscription' | 'runner-offline';
  model: string | null;
  retryAt: number | null;
} | null;

interface State {
  activeRun: { phase: string } | null;
  pending: Pending[];
  outage: Outage;
  messages: Row[];
  bodies?: unknown[];
  turnQueue?: {
    stepId?: string;
    position: number;
    waitingFor: { machineId: string; name: string; running: number; capacity: number } | null;
    blocked?: { kind: string; missing: string[] };
  } | null;
}

const thread = (s: State) => ({
  id: 'chief-home',
  chiefId: 'chief-u1-t1',
  userId: 'u1',
  teamId: 't1',
  title: '修看板计数',
  createdAt: 2,
  updatedAt: 2,
  lastTurnAt: null,
  session: { runtime: 'pi', id: 's2', openedAt: 2 },
  pendingSessionResumeAt: null,
  toolDefHashes: {},
  toolResultHashes: {},
  activeRun: s.activeRun,
  pending: s.pending,
  turnQueue: s.turnQueue ?? null,
});

const FIRST = { id: 'm1', role: 'user', content: '看板拖完卡片计数不对，修一下', createdAt: 10 };

async function mockLive(page: Page, state: State) {
  await page.addInitScript(() => {
    class FakeEventSource {
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(readonly url: string) {
        queueMicrotask(() => this.onopen?.());
      }
      close() {
        this.readyState = 2;
      }
      addEventListener() {}
      removeEventListener() {}
    }
    Object.defineProperty(window, 'EventSource', { configurable: true, value: FakeEventSource });
  });
  const calls: string[] = [];
  await page.route('{http,https}://*/api/**', (route) => {
    const request = route.request();
    const p = new URL(request.url()).pathname;
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const base = '/api/teams/t1/chief/threads/chief-home';
    if (p.startsWith(`${base}/`) && request.method() !== 'GET') {
      calls.push(`${request.method()} ${p.slice(base.length)}`);
      const withdrawn = /^\/messages\/([^/]+)$/.exec(p.slice(base.length));
      if (withdrawn && request.method() === 'DELETE') {
        state.pending = state.pending.filter((x) => x.messageId !== withdrawn[1]);
        state.messages = state.messages.filter((m) => m.id !== withdrawn[1]);
        if (state.turnQueue?.stepId === withdrawn[1]) {
          state.turnQueue = null;
          state.activeRun = null;
        }
        return json({ ok: true });
      }
      if (withdrawn && request.method() === 'PATCH') {
        state.bodies?.push(request.postDataJSON());
        return json({ ok: true });
      }
      if (p.endsWith('/steer')) return json({ steered: true });
      if (p.endsWith('/stop')) {
        state.turnQueue = null;
        state.activeRun = null;
        return json({ delegated: true });
      }
    }
    if (p.startsWith('/api/streams/') && p.endsWith('/conversations') && request.method() === 'PUT') {
      const body = request.postDataJSON() as { revision?: number } | null;
      return json({ revision: body?.revision ?? 0 });
    }
    if (p === '/api/instance') return json({ instance: TEAM, singleUser: true });
    if (p === '/api/user/me') return json(USER);
    if (p === '/api/teams/t1/notifications') return json({ unreadThreadIds: [] });
    if (p === '/api/conversations/chief-home/messages' && request.method() === 'POST') {
      calls.push('send');
      state.bodies?.push(request.postDataJSON());
      return json({ thread: thread(state) }, 201);
    }
    if (p === '/api/teams/t1/chief/threads') return json([thread(state)]);
    if (p === '/api/teams/t1/chief')
      return json({
        chief: {
          id: 'chief-u1-t1',
          userId: 'u1',
          teamId: 't1',
          agent: { agentId: 'agent-1' },
          lastTurnAt: null,
          createdAt: 0,
          tz: null,
        },
        agentActor: AGENT,
        context: null,
        watches: [],
        wakes: [],
        outage: state.outage,
      });
    if (p === '/api/conversations/chief-home/messages') return json({ messages: state.messages });
    if (p === '/api/todos') return json([TASK]);
    if (p === '/api/projects') return json([PROJECT]);
    if (p === '/api/teams/t1/machines') return json([{ id: 'm-ready', name: 'omarchy', online: true }]);
    if (p === '/api/teams/t1/providers') {
      return json({ presets: [], providers: [{ id: 'p-ready', providerId: 'r3-gw', label: 'r3-gw' }] });
    }
    if (p === '/api/teams/t1/routing-settings') return json({ rules: [], policies: [] });
    return json([]);
  });
  return calls;
}

const RETRY_AT = new Date(2026, 10, 1, 9, 0).getTime();

const outageState = (): State => ({
  activeRun: { phase: 'chief' },
  pending: [
    { messageId: 'm1', state: 'held' },
    { messageId: 'm2', state: 'held' },
  ],
  outage: { reason: 'quota', model: 'relay-a/claude-opus', retryAt: RETRY_AT },
  messages: [FIRST, { id: 'm2', role: 'user', content: '顺便把空列提示也改一下', createdAt: 20 }],
});

const busyState = (): State => ({
  activeRun: { phase: 'chief' },
  pending: [
    { messageId: 'm3', state: 'steering' },
    { messageId: 'm4', state: 'steering' },
  ],
  outage: null,
  messages: [
    FIRST,
    { id: 'm3', role: 'user', content: '只看 cairn 项目就行', createdAt: 12 },
    { id: 'm4', role: 'user', content: '再顺便看下空列提示', createdAt: 13 },
  ],
});

test.describe('chief unavailable (T4)', () => {
  test('the banner explains the outage, held messages say they are saved, and there is no stop square', async ({
    page,
  }) => {
    await mockLive(page, outageState());
    await page.goto('/app');
    const home = page.getByTestId('home-c');
    const banner = home.getByTestId('chief-outage');
    await expect(banner).toContainText('Coordinator 暂时不可用');
    await expect(banner).toHaveAttribute('data-variant', 'card');
    await expect(banner).toContainText(/relay-a\/claude-opus.*任务照常运行/);
    await expect(banner.getByRole('button', { name: '给 Coordinator 换模型' })).toBeVisible();
    const held = home.getByTestId('chief-queued-message');
    await expect(held).toHaveCount(2);
    await expect(home.getByTestId('chief-queue')).not.toContainText('恢复后发出');
    await expect(held.first().getByRole('button', { name: '撤回' })).toBeVisible();
    await expect(held.first().getByRole('button', { name: '插话' })).toHaveCount(0);
    await expect(home.getByTestId('chief-stream').getByTestId('chief-queued-message')).toHaveCount(0);
    await expect(home.getByRole('button', { name: '停止 Coordinator 这次回复' })).toHaveCount(0);
    await expect(home.getByTestId('chief-composer-input')).toHaveAttribute(
      'aria-placeholder',
      '可以继续说，恢复后按顺序处理',
    );
    await evidenceShot(page, 'outage-desktop.png');
    await banner.getByRole('button', { name: '给 Coordinator 换模型' }).click();
    await expect(page).toHaveURL(/\/app\/settings\/routing#route-coordinator$/);
  });

  test('an offline Runner is one notice: the transcript card owns it, and no banner or queue card repeats it', async ({
    page,
  }) => {
    await mockLive(page, {
      activeRun: null,
      pending: [],
      outage: { reason: 'runner-offline', model: null, retryAt: null },
      turnQueue: {
        stepId: 'step-1',
        position: 1,
        waitingFor: { machineId: 'mx', name: 'mac-mini', running: 0, capacity: 1 },
        blocked: { kind: 'machine-offline', missing: [] },
      },
      messages: [
        FIRST,
        {
          id: 'runner-offline-mx',
          role: 'system',
          content: JSON.stringify({
            kind: 'runner_offline',
            machineId: 'mx',
            machineName: 'mac-mini',
            lastSeenAt: 10,
            todos: [
              {
                id: 'todo-1',
                seqNum: 9,
                title: '修复看板拖拽后计数不刷新',
                state: 'waiting',
              },
            ],
            backAt: null,
            recoveredAt: null,
          }),
          createdAt: 11,
        },
      ],
    });
    await page.goto('/app');
    const home = page.getByTestId('home-c');
    await expect(home.getByTestId('chief-runner-offline')).toContainText('mac-mini 离线了');
    await expect(home.getByTestId('chief-outage')).toHaveCount(0);
    await expect(home.getByTestId('chief-queue-wait-card')).toHaveCount(0);
  });

  test('withdrawing a held message deletes it and puts the text back in the composer', async ({
    page,
  }) => {
    const calls = await mockLive(page, outageState());
    await page.goto('/app');
    const home = page.getByTestId('home-c');
    await home.getByTestId('chief-queued-message').nth(1).getByRole('button', { name: '撤回' }).click();
    await expect.poll(() => calls).toContain('DELETE /messages/m2');
    await expectDraft(home.getByTestId('chief-composer-input')).toBe('顺便把空列提示也改一下');
    await expect(home.getByTestId('chief-queued-message')).toHaveCount(1);
  });

  test('phone width: the outage card shows its whole reason and stays inside the screen', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockLive(page, outageState());
    await page.goto('/app');
    const banner = page.getByTestId('chief-outage');
    await expect(banner).toContainText('任务照常运行');
    await expect(banner.getByTestId('info-tip')).toHaveCount(0);
    const box = (await banner.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    await evidenceShot(page, 'outage-phone.png');
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(width).toBeLessThanOrEqual(390);
  });

  test('a stored backup-model reply still says which model answered', async ({
    page,
  }) => {
    await mockLive(page, {
      activeRun: null,
      pending: [],
      outage: null,
      messages: [
        FIRST,
        {
          id: 'chief-fallback-s1-2',
          role: 'system',
          content: JSON.stringify({
            kind: 'chief_model_fallback',
            from: 'relay-a/claude-opus',
            to: 'relay-b/glm-4.6',
            stepId: 'm1',
          }),
          createdAt: 11,
        },
        { id: 'user-m1', role: 'user', content: FIRST.content, createdAt: 11 },
        { id: 'm2', role: 'assistant', content: '好，我先看一下看板的计数逻辑。', createdAt: 12 },
        { id: 'user-w1', role: 'user', content: '[wake:settle] 任务 #9 已合并完成', createdAt: 30 },
        { id: 'm5', role: 'assistant', content: '#9 已经合并了。', createdAt: 31 },
      ],
    });
    await page.goto('/app');
    const home = page.getByTestId('home-c');
    const notes = home.getByTestId('chief-fallback-note');
    await expect(notes).toHaveCount(1);
    await expect(notes).toContainText('由备用模型 glm-4.6 回答');
    await expect(home.getByTestId('chief-outage')).toHaveCount(0);
    await evidenceShot(page, 'fallback.png');
  });

  test('the thread says in one quiet line when a turn switches to the backup and when the main model is back', async ({
    page,
  }) => {
    await mockLive(page, {
      activeRun: null,
      pending: [],
      outage: null,
      messages: [
        FIRST,
        {
          id: 'chief-fallback-s1-2',
          role: 'system',
          content: JSON.stringify({
            kind: 'chief_model_fallback',
            from: 'relay-a/claude-opus',
            to: 'relay-b/glm-4.6',
            stepId: 'm1',
            reason: 'auth',
            announced: true,
          }),
          createdAt: 11,
        },
        { id: 'user-m1', role: 'user', content: FIRST.content, createdAt: 11 },
        { id: 'm2', role: 'assistant', content: '好，我先看一下看板的计数逻辑。', createdAt: 12 },
        { id: 'user-m3', role: 'user', content: '再看下空列提示', createdAt: 20 },
        {
          id: 'chief-model-restored-m3',
          role: 'system',
          content: JSON.stringify({
            kind: 'chief_model_restored',
            model: 'relay-a/claude-opus',
            stepId: 'm3',
          }),
          createdAt: 21,
        },
        { id: 'm4', role: 'assistant', content: '空列提示也看过了。', createdAt: 22 },
      ],
    });
    await page.goto('/app');
    const notes = page.getByTestId('home-c').getByTestId('chief-note');
    await expect(notes).toHaveCount(2);
    await expect(notes.nth(0)).toHaveText(
      '主模型 claude-opus 认证失败，这轮改用 glm-4.6',
    );
    await expect(notes.nth(1)).toHaveText(
      '主模型 claude-opus 恢复了，这轮起改回 claude-opus',
    );
    for (const note of await notes.all())
      await expect(note, 'a Coordinator note is a centred line marker').toHaveAttribute(
        'data-variant',
        'separator',
      );
    await evidenceShot(page, 'fallback-switch-lines.png');
  });

  test('a fallback row written before this change still reads as temporarily unavailable', async ({
    page,
  }) => {
    await mockLive(page, {
      activeRun: null,
      pending: [],
      outage: null,
      messages: [
        FIRST,
        {
          id: 'chief-fallback-s1-1',
          role: 'system',
          content: JSON.stringify({
            kind: 'chief_model_fallback',
            from: 'relay-a/claude-opus',
            to: 'relay-b/glm-4.6',
            stepId: 'm1',
            announced: true,
          }),
          createdAt: 11,
        },
        { id: 'm2', role: 'assistant', content: '好，我先看一下看板的计数逻辑。', createdAt: 12 },
      ],
    });
    await page.goto('/app');
    const note = page.getByTestId('home-c').getByTestId('chief-note');
    await expect(note).toHaveCount(1);
    await expect(note).toHaveText(
      '主模型 claude-opus 暂时不可用，这轮改用 glm-4.6',
    );
  });
});

test.describe('chief fallback line in English', () => {
  test.use({ locale: 'en-US' });

  test('the line names the main model, the reason and the backup in English', async ({ page }) => {
    await mockLive(page, {
      activeRun: null,
      pending: [],
      outage: null,
      messages: [
        FIRST,
        {
          id: 'chief-fallback-s1-2',
          role: 'system',
          content: JSON.stringify({
            kind: 'chief_model_fallback',
            from: 'relay-a/claude-opus',
            to: 'relay-b/glm-4.6',
            stepId: 'm1',
            reason: 'auth',
            announced: true,
          }),
          createdAt: 11,
        },
        { id: 'm2', role: 'assistant', content: '看完了，计数在拖拽结束后重算。', createdAt: 12 },
      ],
    });
    await page.goto('/app');
    const note = page.getByTestId('home-c').getByTestId('chief-note');
    await expect(note).toHaveCount(1);
    await expect(note).toHaveText(
      'Main model claude-opus failed to authenticate, so this turn uses glm-4.6',
    );
  });
});

test.describe('send and stop while the Coordinator is replying (T5)', () => {
  test('messages sent during a running turn stay in the conversation, in server order, with no queue capsules', async ({
    page,
  }) => {
    await mockLive(page, busyState());
    await page.goto('/app');
    const home = page.getByTestId('home-c');
    const stream = home.getByTestId('chief-stream');
    const first = stream.getByTestId('chief-msg').filter({ hasText: '只看 cairn 项目就行' });
    const second = stream.getByTestId('chief-msg').filter({ hasText: '再顺便看下空列提示' });
    await expect(first).toHaveCount(1);
    await expect(second).toHaveCount(1);
    expect(await verticalGap(page, first, second)).toBeGreaterThanOrEqual(0);
    const working = stream.getByTestId('chief-msg').last();
    await expect(working).not.toContainText('再顺便看下空列提示');
    expect(await verticalGap(page, second, working)).toBeGreaterThanOrEqual(0);
    await expect(home.getByTestId('chief-queue')).toHaveCount(0);
    await expect(stream.locator('[data-steering]')).toHaveCount(2);
    await evidenceShot(page, 'sent-mid-turn.png');
  });

  test('an unread steer can be withdrawn and its text returns to the composer', async ({
    page,
  }) => {
    const calls = await mockLive(page, busyState());
    await page.goto('/app');
    const home = page.getByTestId('home-c');
    const row = home.getByTestId('chief-msg').filter({ hasText: '再顺便看下空列提示' });
    await row.getByTestId('chief-bubble').hover();
    await row.locator('[data-slot="message-meta"]').getByTestId('chief-steer-withdraw').click();
    await expect.poll(() => calls).toContain('DELETE /messages/m4');
    await expectDraft(home.getByTestId('chief-composer-input')).toBe('再顺便看下空列提示');
  });

  test('withdrawing an unread quoted steer while a draft exists keeps the draft and brings the quote back as an item', async ({
    page,
  }) => {
    const quoted = '<!-- reply source=m1 -->\n> 先看看列表\n\n再顺便看下空列提示';
    const state = busyState();
    state.messages = state.messages.map((row) =>
      row.id === 'm4' ? { ...row, content: quoted } : row,
    );
    const calls = await mockLive(page, state);
    await page.goto('/app');
    const home = page.getByTestId('home-c');
    const input = home.getByTestId('chief-composer-input');
    await input.fill('还在写的草稿');
    const row = home.getByTestId('chief-msg').filter({ hasText: '再顺便看下空列提示' });
    await row.getByTestId('chief-bubble').hover();
    await row.locator('[data-slot="message-meta"]').getByTestId('chief-steer-withdraw').click();
    await expect.poll(() => calls).toContain('DELETE /messages/m4');
    await expectDraft(input).toBe('还在写的草稿');
    await expect(home.getByTestId('composer-quote-reply')).toHaveText('再顺便看下空列提示');
  });

  test('Cmd+Enter and Enter during a running turn both send immediately with no queue mode', async ({
    page,
  }) => {
    const state = { ...busyState(), pending: [], messages: [FIRST], bodies: [] as unknown[] };
    await mockLive(page, state);
    await page.goto('/app');
    const input = page.getByTestId('home-c').getByTestId('chief-composer-input');
    await input.fill('说错了，明天是星期几');
    await input.press('ControlOrMeta+Enter');
    await expect.poll(() => state.bodies.length).toBe(1);
    expect(state.bodies[0]).toEqual(expect.objectContaining({ content: '说错了，明天是星期几' }));
    expect(state.bodies[0]).not.toHaveProperty('mode');
    await input.fill('顺便看下空列');
    await input.press('Enter');
    await expect.poll(() => state.bodies.length).toBe(2);
    expect(state.bodies[1]).not.toHaveProperty('mode');
  });

  test('queued messages sit above the composer and can be removed', async ({ page }) => {
    const state: State = {
      ...busyState(),
      pending: [
        { messageId: 'm3', state: 'queued' },
        { messageId: 'm4', state: 'queued' },
      ],
      bodies: [],
    };
    const calls = await mockLive(page, state);
    await page.goto('/app');
    const home = page.getByTestId('home-c');
    const rows = home.getByTestId('chief-queued-message');
    await expect(rows).toHaveCount(2);
    await expect(home.getByTestId('chief-stream').getByText('只看 cairn 项目就行')).toHaveCount(0);
    await expect(home.getByTestId('chief-queue')).not.toContainText('这一轮后发出');
    await expect(rows.last().getByTestId('chief-queued-steer')).toHaveCount(0);
    const input = home.getByTestId('chief-composer-input');
    await input.click();
    const queueBox = await home.getByTestId('chief-queue').boundingBox();
    const composerBox = await home.locator('[data-slot="composer-glass"]').boundingBox();
    expect(queueBox).not.toBeNull();
    expect(composerBox).not.toBeNull();
    if (queueBox !== null && composerBox !== null) {
      expect(queueBox.y + queueBox.height).toBeLessThanOrEqual(composerBox.y - 4);
    }
    await evidenceShot(page, 'queued-focused-desktop.png');
    await input.fill('还在写的草稿');
    await rows.last().getByRole('button', { name: '删除' }).click();
    await expect.poll(() => calls).toContain('DELETE /messages/m4');
    await expectDraft(input).toBe('还在写的草稿\n再顺便看下空列提示');
  });

  test('a queued message of quotes alone is listed by its quoted words', async ({ page }) => {
    const state: State = {
      ...busyState(),
      pending: [{ messageId: 'm4', state: 'queued' }],
      bodies: [],
    };
    state.messages = state.messages.map((row) =>
      row.id === 'm4'
        ? {
            ...row,
            content:
              '<!-- reply source=m1 lines=0 -->\n> 先看看列表\n<!-- reply source=m3 lines=0 -->\n> 只看 cairn 项目就行',
          }
        : row,
    );
    await mockLive(page, state);
    await page.goto('/app');
    const row = page.getByTestId('home-c').getByTestId('chief-queued-message');
    await expect(row).toContainText('先看看列表');
    await expect(row).toContainText('只看 cairn 项目就行');
    await expect(row).not.toContainText('<!--');
  });

  test('a busy Coordinator shows stop when empty and morphs back to send while typing', async ({
    page,
  }) => {
    await mockLive(page, busyState());
    await page.goto('/app');
    const home = page.getByTestId('home-c');
    await expect(home.getByTestId('chief-composer-stop')).toBeVisible();
    await expect(home.getByTestId('chief-composer-send')).toHaveCount(0);
    await home.getByTestId('chief-composer-input').fill('再加一句');
    await expect(home.getByRole('button', { name: '发送' })).toBeVisible();
    await expect(home.getByTestId('chief-composer-stop')).toHaveCount(0);
  });

  test('Esc in the composer stops the running reply', async ({ page }) => {
    const calls = await mockLive(page, busyState());
    await page.goto('/app');
    const input = page.getByTestId('home-c').getByTestId('chief-composer-input');
    await input.focus();
    await input.press('Escape');
    await expect.poll(() => calls.filter((c) => c === 'POST /stop').length).toBe(1);
    expect(calls).not.toContain('send');
  });

  test('typing 停止 sends it as a message to the Coordinator, it does not press stop', async ({
    page,
  }) => {
    const calls = await mockLive(page, busyState());
    await page.goto('/app');
    const input = page.getByTestId('home-c').getByTestId('chief-composer-input');
    await input.fill('停止');
    await input.press('Enter');
    await expect.poll(() => calls).toContain('send');
    expect(calls).not.toContain('POST /stop');
  });

  test('stop on a turn still waiting for a machine ends it and keeps its message', async ({
    page,
  }) => {
    const calls = await mockLive(page, {
      activeRun: { phase: 'chief' },
      pending: [],
      outage: null,
      messages: [FIRST],
      turnQueue: {
        stepId: 'm1',
        position: 1,
        waitingFor: { machineId: 'mac-1', name: 'studio-mac.local', running: 0, capacity: 8 },
      },
    });
    await page.goto('/app');
    const home = page.getByTestId('home-c');
    await expect(home.getByTestId('typing-dots')).toHaveAttribute('aria-label', /studio-mac\.local/);
    const input = home.getByTestId('chief-composer-input');
    await input.focus();
    await input.press('Escape');
    await expect.poll(() => calls).toContain('POST /stop');
    expect(calls).not.toContain('DELETE /messages/m1');
    await expectDraft(input).toBe('');
    await expect(home.getByText(FIRST.content, { exact: true })).toBeVisible();
    await expect(home.getByRole('button', { name: '发送' })).toBeVisible();
    await evidenceShot(page, 'stop-queued-turn.png');
  });

  test('while the turn still waits for a machine the composer says new messages queue behind it', async ({
    page,
  }) => {
    await mockLive(page, {
      activeRun: { phase: 'chief' },
      pending: [],
      outage: null,
      messages: [FIRST],
      turnQueue: {
        stepId: 'm1',
        position: 1,
        waitingFor: { machineId: 'mac-1', name: 'studio-mac.local', running: 0, capacity: 8 },
      },
    });
    await page.goto('/app');
    const input = page.getByTestId('home-c').getByTestId('chief-composer-input');
    await expect(input).toHaveAttribute('aria-placeholder', '尚未开始，新消息会排在后面');
  });

  test('a running turn takes new messages into itself and the composer says so', async ({
    page,
  }) => {
    await mockLive(page, { ...busyState(), pending: [], messages: [FIRST] });
    await page.goto('/app');
    const home = page.getByTestId('home-c');
    await expect(home.getByTestId('chief-composer-input')).toHaveAttribute(
      'aria-placeholder',
      '继续说，会直接打断',
    );
    await expect(home.getByTestId('chief-queue')).toHaveCount(0);
  });

  test('a running turn leaves the answered turn above it alone: no tool names show anywhere', async ({
    page,
  }) => {
    const call = (id: string, name: string, at: number) => ({
      id,
      role: 'assistant',
      content: {
        kind: 'toolcall',
        call: { id, name, arguments: {}, startedAt: at, endedAt: at + 1000, result: '{}' },
      },
      createdAt: at,
    });
    await mockLive(page, {
      activeRun: { phase: 'chief' },
      pending: [],
      outage: null,
      messages: [
        { id: 'u-q', role: 'user', content: '？', createdAt: 1 },
        call('t-1', 'pull_requests', 2),
        call('t-2', 'issues', 3),
        call('t-3', 'run_builds', 4),
        { id: 'a-1', role: 'assistant', content: '已派发 #9。', createdAt: 5 },
        { id: 'u-stop', role: 'user', content: '停止', createdAt: 6 },
      ],
    });
    await page.goto('/app');
    const home = page.getByTestId('home-c');
    const reply = home.getByTestId('chief-msg').filter({ hasText: '已派发 #9。' });
    await expect(reply).toHaveCount(1);
    await expect(reply.getByTestId('chief-turn-tools')).toHaveCount(0);
    await evidenceShot(page, 'tools-once.png');
    // The greeting also ends with "？"; the user question is the second row.
    const question = home.getByTestId('chief-msg').nth(1);
    expect(await verticalGap(page, question, reply)).toBeLessThan(48);
    for (const name of ['pull_requests', 'issues', 'run_builds']) {
      await expect(home.getByText(name, { exact: true })).toHaveCount(0);
    }
  });

  test('a stopped turn says no task was created', async ({ page }) => {
    await mockLive(page, {
      activeRun: null,
      pending: [],
      outage: null,
      messages: [
        FIRST,
        {
          id: 'chief-stop-m1',
          role: 'system',
          content: JSON.stringify({ kind: 'chief_turn_stopped', todos: [] }),
          createdAt: 11,
        },
      ],
    });
    await page.goto('/app');
    const home = page.getByTestId('home-c');
    await expect(home.getByTestId('chief-stopped')).toHaveText('已停止，没有建任务。');
    await expect(home.getByTestId('chief-stopped')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(home.getByRole('alert')).toHaveCount(0);
    await expect(home.getByRole('button', { name: '发送' })).toBeVisible();
  });

  test('a stop after a task was created names and links the task', async ({ page }) => {
    await mockLive(page, {
      activeRun: null,
      pending: [],
      outage: null,
      messages: [
        FIRST,
        {
          id: 'chief-stop-m1',
          role: 'system',
          content: JSON.stringify({
            kind: 'chief_turn_stopped',
            todos: [{ id: 'todo-1', seq: 9, title: TASK.title }],
          }),
          createdAt: 11,
        },
      ],
    });
    await page.goto('/app');
    const stopped = page.getByTestId('chief-stopped');
    await expect(stopped).toContainText('已停止。停之前已经建了任务');
    await evidenceShot(page, 'stopped-with-task.png');
    await stopped.getByRole('link', { name: TASK.title }).click();
    await expect(page).toHaveURL(/[?&]task=todo-1/);
  });
});

test.describe('held messages never push the input out of the composer', () => {
  for (const target of [{ name: 'home at 600px height', url: '/app', width: 1440, height: 600 }]) {
    test(`ten held messages keep the input and send button in view (${target.name})`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: target.width, height: target.height });
      const held = Array.from({ length: 10 }, (_, n) => ({
        id: `q${n}`,
        role: 'user',
        content: `Held message number ${n + 1} with enough words to look like a real follow-up`,
        createdAt: 12 + n,
      }));
      await mockLive(page, {
        activeRun: { phase: 'chief' },
        pending: held.map((row) => ({ messageId: row.id, state: 'held' as const })),
        outage: { reason: 'quota', model: 'relay-a/claude-opus', retryAt: RETRY_AT },
        messages: [FIRST, ...held],
      });
      await page.goto(target.url);
      const root = page.getByTestId('home-c');
      await expect(root.getByTestId('chief-queued-message')).toHaveCount(3);
      await root.getByTestId('chief-queue-more').click();
      await expect(root.getByTestId('chief-queued-message')).toHaveCount(10);
      await expect(root.getByTestId('chief-composer-input')).toBeInViewport({ ratio: 1 });
      await expect(root.getByRole('button', { name: '发送' })).toBeInViewport({ ratio: 1 });
    });
  }
});

test.describe('pressing Enter while Coordinator turn runs clears composer immediately', () => {
  test('M1 clears on Enter during live SSE ticks so immediate M2 sends as a separate second message', async ({
    page,
  }) => {
    const bodies: unknown[] = [];
    const s = busyState();
    s.bodies = bodies;
    await mockLive(page, s);
    await page.addInitScript(() => {
      const Orig = window.EventSource;
      class TickingEventSource extends Orig {
        constructor(url: string) {
          super(url);
          if (url.includes('/api/teams/') && url.includes('/stream')) {
            queueMicrotask(() => {
              this.onmessage?.({
                data: JSON.stringify({
                  type: 'hello',
                  connectionId: 'conn-e2e',
                  followRevision: true,
                }),
              });
            });
            let ticks = 0;
            const id = window.setInterval(() => {
              ticks += 1;
              this.onmessage?.({
                data: JSON.stringify({
                  type: 'conversation',
                  conversationId: 'chief-home',
                  event: { type: 'thinking_delta', text: ticks === 1 ? '正在排查' : '·' },
                }),
              });
            }, 30);
            window.setTimeout(() => window.clearInterval(id), 1500);
          }
        }
      }
      Object.defineProperty(window, 'EventSource', { configurable: true, value: TickingEventSource });
    });

    await page.goto('/app');
    const root = page.getByTestId('home-c');
    await expect(root.getByTestId('typing-dots')).toBeVisible();
    const input = root.getByTestId('chief-composer-input');
    await input.click();
    await input.pressSequentially('第一条插话', { delay: 5 });
    await input.press('Enter');
    await expectDraft(input).toBe('');

    await input.pressSequentially('第二条插话', { delay: 5 });
    await input.press('Enter');
    await expectDraft(input).toBe('');

    await expect.poll(() => bodies.length).toBe(2);
    expect(bodies[0]).toMatchObject({ content: '第一条插话' });
    expect(bodies[1]).toMatchObject({ content: '第二条插话' });
  });

  test('sending and steering user messages keep the normal solid owner bubble style without dimming or outlined jumps', async ({
    page,
  }) => {
    const s = busyState();
    s.pending = [];
    s.messages = [FIRST];
    let releasePost!: () => void;
    const postGate = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    await mockLive(page, s);
    await page.route('{http,https}://*/api/conversations/chief-home/messages', async (route) => {
      const req = route.request();
      if (req.method() !== 'POST') return route.fallback();
      const body = req.postDataJSON() as { content: string };
      await postGate;
      const msg = { id: 'm-steer-2', role: 'user', content: body.content, createdAt: 20 };
      s.messages.push(msg);
      s.pending.push({ messageId: 'm-steer-2', state: 'steering' });
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ thread: thread(s) }),
      });
    });

    await page.goto('/app');
    const root = page.getByTestId('home-c');
    const settledBubble = root
      .getByTestId('chief-msg')
      .filter({ hasText: FIRST.content })
      .getByTestId('chief-bubble');
    await expect(settledBubble).toBeVisible();
    const settledBg = await settledBubble.evaluate((el) => getComputedStyle(el).backgroundColor);

    const input = root.getByTestId('chief-composer-input');
    await input.fill('第二条马上跟上');
    await input.press('Enter');

    const sendingBubble = root.locator('[data-delivery="sending"]');
    await expect(sendingBubble).toHaveText('第二条马上跟上');
    expect(
      await sendingBubble.evaluate((el) => ({
        opacity: getComputedStyle(el).opacity,
        bg: getComputedStyle(el).backgroundColor,
      })),
    ).toEqual({ opacity: '1', bg: settledBg });

    releasePost();
    await page.evaluate(() => {});
    await expect.poll(() => s.pending.length).toBe(1);
    const steeringRow = root.getByTestId('chief-msg').filter({ hasText: '第二条马上跟上' });
    const steeringBubble = steeringRow.locator('[data-steering]');
    await expect(steeringBubble).toBeVisible();
    expect(
      await steeringBubble.evaluate((el) => ({
        opacity: getComputedStyle(el).opacity,
        bg: getComputedStyle(el).backgroundColor,
      })),
    ).toEqual({ opacity: '1', bg: settledBg });
  });

  test('streamed text keeps activity visible below, mid-turn steer stays ordered below streamed text, and turn settle clears working status', async ({
    page,
  }) => {
    const baseAt = Date.now() - 8_000;
    const s: State = {
      activeRun: { phase: 'chief' },
      pending: [],
      outage: null,
      messages: [
        { id: 'm1', role: 'user', content: '帮我看一下刚才那张截图的问题', createdAt: baseAt },
      ],
    };
    await mockLive(page, s);
    await page.addInitScript(() => {
      type FrameHandler = ((e: { data: string }) => void) | null;
      type WindowWithPushSse = Window & { __pushSse?: (payload: object) => void };
      const win = window as WindowWithPushSse;
      class ControllableEventSource {
        readyState = 1;
        onopen: (() => void) | null = null;
        onmessage: FrameHandler = null;
        onerror: (() => void) | null = null;
        constructor(readonly url: string) {
          queueMicrotask(() => {
            this.onopen?.();
            if (url.includes('/stream')) {
              this.onmessage?.({
                data: JSON.stringify({
                  type: 'hello',
                  connectionId: 'conn-live-ux',
                  followRevision: true,
                }),
              });
              win.__pushSse = (payload: object) => {
                this.onmessage?.({ data: JSON.stringify(payload) });
              };
            }
          });
        }
        close() {
          this.readyState = 2;
        }
        addEventListener() {}
        removeEventListener() {}
      }
      Object.defineProperty(window, 'EventSource', {
        configurable: true,
        value: ControllableEventSource,
      });
    });

    await page.route('{http,https}://*/api/conversations/chief-home/messages', async (route) => {
      const req = route.request();
      if (req.method() !== 'POST') return route.fallback();
      const body = req.postDataJSON() as { content: string; clientMessageId?: string };
      const msg = {
        id: 'm2',
        role: 'user',
        content: body.content,
        createdAt: baseAt + 2_000,
        ...(body.clientMessageId ? { clientMessageId: body.clientMessageId } : {}),
      };
      s.messages.push(msg);
      s.pending = [{ messageId: 'm2', state: 'steering' }];
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ thread: thread(s), message: msg }),
      });
    });

    const shotDir = process.env.LIVE_UX_SHOT_DIR;
    const capture = async (name: string) => {
      if (!shotDir) return;
      await page.screenshot({ path: `${shotDir}/${name}` });
    };

    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 1440, height: 900 });
    const subscribed = page.waitForResponse(
      (res) => res.url().includes('/api/streams/conn-live-ux/conversations') && res.status() === 200,
    );
    await page.goto('/app');
    const root = page.getByTestId('home-c');
    const stream = root.getByTestId('chief-stream');
    await expect(stream.getByTestId('typing-dots')).toBeVisible();
    await subscribed;
    await page.waitForFunction(
      () => typeof (window as Window & { __pushSse?: unknown }).__pushSse === 'function',
    );
    await page.evaluate(() => {
      const push = (window as Window & { __pushSse?: (p: object) => void }).__pushSse;
      if (!push) throw new Error('__pushSse not initialized');
      push({
        type: 'conversation',
        conversationId: 'chief-home',
        event: { type: 'text_delta', text: '我先看一下你的截图。' },
      });
      push({
        type: 'conversation',
        conversationId: 'chief-home',
        event: {
          type: 'activity',
          activity: { stepId: 'step-1', phase: 'tool', tool: 'attachment', at: Date.now() },
        },
      });
    });

    const streamedText = stream.getByTestId('chief-streaming-text');
    const liveActivity = stream.getByTestId('typing-dots');
    await expect(streamedText).toContainText('我先看一下你的截图。');
    await expect(liveActivity).toContainText('正在查看附件…');
    expect(await verticalGap(page, streamedText, liveActivity)).toBeGreaterThanOrEqual(0);
    await capture('01-streamed-with-activity-1440-light.png');

    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await capture('02-streamed-with-activity-1440-dark.png');

    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await capture('03-streamed-with-activity-390-dark.png');

    await page.evaluate(() => document.documentElement.classList.remove('dark'));
    await page.emulateMedia({ colorScheme: 'light' });
    await capture('04-streamed-with-activity-390-light.png');

    await page.setViewportSize({ width: 1440, height: 900 });
    const input = root.getByTestId('chief-composer-input');
    await input.fill('你不用再看我的截图');
    await input.press('Enter');

    const preSteerReply = stream.getByTestId('chief-msg').filter({ hasText: '我先看一下你的截图。' });
    const userSteer = stream.getByTestId('chief-msg').filter({ hasText: '你不用再看我的截图' });
    await expect(preSteerReply).toHaveCount(1);
    await expect(userSteer).toHaveCount(1);
    await expect(root.getByTestId('chief-queue')).toHaveCount(0);
    expect(await verticalGap(page, preSteerReply, userSteer)).toBeGreaterThanOrEqual(0);
    expect(await verticalGap(page, userSteer, stream.getByTestId('typing-dots'))).toBeGreaterThanOrEqual(0);
    await capture('05-mid-turn-steer-ordered-1440-light.png');

    await page.emulateMedia({ colorScheme: 'dark' });
    await capture('06-mid-turn-steer-ordered-1440-dark.png');
    await page.emulateMedia({ colorScheme: 'light' });

    const sealedAssistant = {
      id: 'chief-msg-step-1-steer-s1',
      role: 'assistant',
      content: [{ type: 'text', text: '我先看一下你的截图。' }],
      createdAt: baseAt + 1_999,
    };
    const finalAssistant = {
      id: 'chief-msg-step-1',
      role: 'assistant',
      content: [{ type: 'text', text: '好的，那我不看截图了，直接按你的描述来排查。' }],
      createdAt: baseAt + 3_000,
    };
    s.messages = [s.messages[0]!, sealedAssistant, s.messages[1]!, finalAssistant];
    s.pending = [];
    s.activeRun = null;

    await page.evaluate(
      ({ sealed, finalMsg }) => {
        const push = (window as Window & { __pushSse?: (p: object) => void }).__pushSse;
        if (!push) throw new Error('__pushSse not initialized');
        push({
          type: 'conversation',
          conversationId: 'chief-home',
          event: { type: 'message', message: sealed },
        });
        push({
          type: 'conversation',
          conversationId: 'chief-home',
          event: { type: 'message', message: finalMsg },
        });
        push({
          type: 'conversation',
          conversationId: 'chief-home',
          event: {
            type: 'step',
            step: {
              id: 'step-1',
              buildId: 'chief-home',
              kind: 'chief',
              machineId: null,
              createdAt: 1000,
              status: 'done',
              checkpointCommit: null,
              skillInjection: null,
            },
          },
        });
        push({ type: 'chief.updated' });
      },
      { sealed: sealedAssistant, finalMsg: finalAssistant },
    );

    const finalReply = stream
      .getByTestId('chief-msg')
      .filter({ hasText: '好的，那我不看截图了，直接按你的描述来排查。' });
    await expect(finalReply).toHaveCount(1);
    await expect(stream.getByTestId('typing-dots')).toHaveCount(0);
    expect(await verticalGap(page, preSteerReply, userSteer)).toBeGreaterThanOrEqual(0);
    expect(await verticalGap(page, userSteer, finalReply)).toBeGreaterThanOrEqual(0);
    await capture('07-settled-clean-1440-light.png');
  });

  test('keeps pre-tool and post-tool Coordinator replies visible across dispatch_task without overwriting either', async ({
    page,
  }) => {
    const baseAt = Date.now() - 10_000;
    const s: State = {
      activeRun: { phase: 'chief' },
      pending: [],
      outage: null,
      messages: [{ id: 'm1', role: 'user', content: '排查两个问题', createdAt: baseAt }],
    };
    await mockLive(page, s);
    await page.addInitScript(() => {
      type FrameHandler = ((e: { data: string }) => void) | null;
      type WindowWithPushSse = Window & { __pushSse?: (payload: object) => void };
      const win = window as WindowWithPushSse;
      class ControllableEventSource {
        readyState = 1;
        onopen: (() => void) | null = null;
        onmessage: FrameHandler = null;
        onerror: (() => void) | null = null;
        constructor(readonly url: string) {
          queueMicrotask(() => {
            this.onopen?.();
            if (url.includes('/stream')) {
              this.onmessage?.({
                data: JSON.stringify({
                  type: 'hello',
                  connectionId: 'conn-multi-seg',
                  followRevision: true,
                }),
              });
              win.__pushSse = (payload: object) => {
                this.onmessage?.({ data: JSON.stringify(payload) });
              };
            }
          });
        }
        close() {
          this.readyState = 2;
        }
        addEventListener() {}
        removeEventListener() {}
      }
      Object.defineProperty(window, 'EventSource', {
        configurable: true,
        value: ControllableEventSource,
      });
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    const subscribed = page.waitForResponse(
      (res) =>
        res.url().includes('/api/streams/conn-multi-seg/conversations') && res.status() === 200,
    );
    await page.goto('/app');
    const stream = page.getByTestId('home-c').getByTestId('chief-stream');
    await expect(stream.getByTestId('typing-dots')).toBeVisible();
    await subscribed;
    await page.waitForFunction(
      () => typeof (window as Window & { __pushSse?: unknown }).__pushSse === 'function',
    );

    const seg0 = {
      id: 'chief-msg-step-1-seg-0',
      role: 'assistant',
      content: [{ type: 'text', text: '前面那句话已经记下了。' }],
      createdAt: baseAt + 1_000,
    };
    const dispatchRow = {
      id: 'dispatch-call-w1',
      role: 'assistant',
      content: {
        kind: 'toolcall',
        call: {
          id: 'dispatch-w1',
          name: 'dispatch_task',
          arguments: { title: '排查新问题' },
          result: { id: 'todo-w1', todoId: 'todo-w1', title: '排查新问题' },
        },
      },
      createdAt: baseAt + 1_200,
    };
    s.messages = [s.messages[0]!, seg0, dispatchRow];

    await page.evaluate(
      ({ firstSeg, toolRow }) => {
        const push = (window as Window & { __pushSse?: (p: object) => void }).__pushSse;
        if (!push) throw new Error('__pushSse not initialized');
        push({
          type: 'conversation',
          conversationId: 'chief-home',
          event: { type: 'text_delta', text: '前面那句话已经记下了。' },
        });
        push({
          type: 'conversation',
          conversationId: 'chief-home',
          event: { type: 'message', message: firstSeg },
        });
        push({
          type: 'conversation',
          conversationId: 'chief-home',
          event: {
            type: 'activity',
            activity: { stepId: 'step-1', phase: 'tool', tool: 'dispatch_task', at: Date.now() },
          },
        });
        push({
          type: 'conversation',
          conversationId: 'chief-home',
          event: { type: 'text_delta', text: '新开任务排查。' },
        });
        push({
          type: 'conversation',
          conversationId: 'chief-home',
          event: { type: 'message', message: toolRow },
        });
      },
      { firstSeg: seg0, toolRow: dispatchRow },
    );

    const firstReply = stream.getByTestId('chief-msg').filter({ hasText: '前面那句话已经记下了。' });
    const secondStreaming = stream.getByTestId('chief-streaming-text');
    await expect(firstReply).toHaveCount(1);
    await expect(secondStreaming).toContainText('新开任务排查。');
    expect(await verticalGap(page, firstReply, secondStreaming)).toBeGreaterThanOrEqual(0);

    const finalMsg = {
      id: 'chief-msg-step-1',
      role: 'assistant',
      content: [{ type: 'text', text: '新开任务排查。' }],
      createdAt: baseAt + 2_000,
    };
    s.messages = [s.messages[0]!, seg0, dispatchRow, finalMsg];
    s.activeRun = null;

    await page.evaluate(
      ({ finalReply }) => {
        const push = (window as Window & { __pushSse?: (p: object) => void }).__pushSse;
        if (!push) throw new Error('__pushSse not initialized');
        push({
          type: 'conversation',
          conversationId: 'chief-home',
          event: { type: 'message', message: finalReply },
        });
        push({
          type: 'conversation',
          conversationId: 'chief-home',
          event: {
            type: 'step',
            step: {
              id: 'step-1',
              buildId: 'chief-home',
              kind: 'chief',
              machineId: null,
              createdAt: 1000,
              status: 'done',
              checkpointCommit: null,
              skillInjection: null,
            },
          },
        });
        push({ type: 'chief.updated' });
      },
      { finalReply: finalMsg },
    );

    const secondReply = stream.getByTestId('chief-msg').filter({ hasText: '新开任务排查。' });
    await expect(firstReply).toHaveCount(1);
    await expect(secondReply).toHaveCount(1);
    await expect(stream.getByTestId('typing-dots')).toHaveCount(0);
    expect(await verticalGap(page, firstReply, secondReply)).toBeGreaterThanOrEqual(0);
  });
});
