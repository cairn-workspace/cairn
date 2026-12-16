import type { AvailableInstallation, RawEvent, Runtime, SessionOptions } from '@cairn/oar-runtime';
import { QUICK_REPLIES_MAX, QUICK_REPLY_MAX_CHARS } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { chief, chiefMessage, chiefThread } from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';
import { nowMs } from '../src/lib/ids.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/oar-coordinator-runtime.js';
import { generateAndStoreSuggestedReplies } from '../src/services/oar-suggested-replies.js';

function seedConversation(db: ReturnType<typeof openMemoryDb>, threadId = 'chief-qr-1') {
  const { user, team } = seed(db);
  const now = nowMs();
  const chiefId = 'c1';
  db.insert(chief)
    .values({ id: chiefId, userId: user.id, teamId: team.id, createdAt: now })
    .onConflictDoNothing()
    .run();
  db.insert(chiefThread)
    .values({
      id: threadId,
      chiefId,
      userId: user.id,
      teamId: team.id,
      projectId: null,
      title: 'Coordinator',
      sessionId: `sess-${threadId}`,
      sessionOpenedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return threadId;
}

function fakeNoToolsRuntime(replyText: string | (() => never)): {
  runtime: Runtime;
  openedOptions: SessionOptions[];
  prompts: string[];
} {
  const openedOptions: SessionOptions[] = [];
  const prompts: string[] = [];
  const runtime = {
    async installation() {
      return { kind: 'available', version: '1.0.0-fake' } as unknown as AvailableInstallation;
    },
    async session(_installation: AvailableInstallation, options: SessionOptions) {
      openedOptions.push(options);
      const observers = new Set<(record: RawEvent) => void>();
      let seq = 0;
      const emit = (record: RawEvent) => {
        for (const fn of observers) fn(record);
      };
      return {
        id: 'fake-qr-session',
        rawEvents(fn: (record: RawEvent) => void) {
          observers.add(fn);
          return () => observers.delete(fn);
        },
        async prompt(input: string) {
          prompts.push(input);
          const text = typeof replyText === 'function' ? replyText() : replyText;
          emit({
            kind: 'frame',
            seq: seq++,
            receivedAt: Date.now(),
            sessionId: 'fake-qr-session',
            agentPath: [],
            body: {
              type: 'assistant',
              native: null,
              events: [
                { kind: 'text_delta', text },
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ],
            },
          });
          return { kind: 'accepted' as const };
        },
        async deliver() {
          return { kind: 'accepted' as const };
        },
        async abort() {},
        async dispose() {},
      };
    },
  } as unknown as Runtime;
  return { runtime, openedOptions, prompts };
}

describe('oar post-turn suggested replies', () => {
  test('generates, stores quick-replies-<stepId>, and publishes SSE on substantive user & worker_completion turns', async () => {
    const db = openMemoryDb();
    const threadId = seedConversation(db);
    const published: Array<{ threadId: string; id: string }> = [];
    const convHub = {
      publishMessage: (tid: string, row: { id: string }) =>
        published.push({ threadId: tid, id: row.id }),
    } as never;

    const { runtime, openedOptions } = fakeNoToolsRuntime(
      '```json\n["查看完整实现","运行回归测试","继续下一步"]\n```',
    );

    const replies = await generateAndStoreSuggestedReplies(
      { db, convHub, runtimeOverride: runtime },
      {
        threadId,
        stepId: 'step-user-1',
        kind: 'user',
        status: 'completed',
        suppressNoop: false,
        userPrompt: '帮我查一下 coordinator-workspace.ts 有多少行',
        assistantText: '已完成统计：coordinator-workspace.ts 共 210 行，包含三个导出函数。',
        model: 'anthropic-ultra/claude-sonnet-5-5',
      },
    );

    expect(replies).toEqual(['查看完整实现', '运行回归测试', '继续下一步']);
    expect(openedOptions[0]?.mcpServers).toEqual([]);
    expect(openedOptions[0]?.model).toBe('anthropic-ultra/claude-sonnet-5-5');

    const stored = db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, 'quick-replies-step-user-1'))
      .get();
    expect(stored?.role).toBe('system');
    expect(published).toEqual([{ threadId, id: 'quick-replies-step-user-1' }]);

    // Also works for worker_completion turns.
    const { runtime: settleRuntime } = fakeNoToolsRuntime('["Run tests","Commit changes"]');
    const settleReplies = await generateAndStoreSuggestedReplies(
      { db, convHub, runtimeOverride: settleRuntime },
      {
        threadId,
        stepId: 'step-settle-2',
        kind: 'worker_completion',
        status: 'completed',
        suppressNoop: false,
        userPrompt: '[wake:settle] worker finished',
        assistantText: 'Worker completed the inspection and delivered the full summary report.',
      },
    );
    expect(settleReplies).toEqual(['Run tests', 'Commit changes']);
  });

  test('skips trivial replies, automation_wake, noop, failed turns, and pending question cards', async () => {
    const db = openMemoryDb();
    const threadId = seedConversation(db);
    let called = false;
    const { runtime } = fakeNoToolsRuntime(() => {
      called = true;
      throw new Error('should not be called');
    });

    const common = {
      threadId,
      userPrompt: 'hello',
      assistantText: '这是一段足够长的有效回复内容，用于验证跳过条件是否生效。',
    };

    expect(
      await generateAndStoreSuggestedReplies(
        { db, runtimeOverride: runtime },
        {
          ...common,
          stepId: 's1',
          kind: 'automation_wake',
          status: 'completed',
          suppressNoop: false,
        },
      ),
    ).toEqual([]);
    expect(
      await generateAndStoreSuggestedReplies(
        { db, runtimeOverride: runtime },
        { ...common, stepId: 's2', kind: 'user', status: 'completed', suppressNoop: true },
      ),
    ).toEqual([]);
    expect(
      await generateAndStoreSuggestedReplies(
        { db, runtimeOverride: runtime },
        { ...common, stepId: 's3', kind: 'user', status: 'failed', suppressNoop: false },
      ),
    ).toEqual([]);
    expect(
      await generateAndStoreSuggestedReplies(
        { db, runtimeOverride: runtime },
        {
          ...common,
          stepId: 's4',
          kind: 'user',
          status: 'completed',
          suppressNoop: false,
          assistantText: '收到',
        },
      ),
    ).toEqual([]);

    // Pending question card suppresses quick replies.
    db.insert(chiefMessage)
      .values({
        id: 'ask-pending-1',
        threadId,
        role: 'system',
        content: JSON.stringify({
          kind: 'ask_user_question',
          requestId: 'req-1',
          status: 'pending',
          questions: [
            {
              header: 'Choice',
              question: 'Pick one',
              options: [{ label: 'A', description: 'Opt A' }],
              multiSelect: false,
            },
          ],
          answers: null,
        }),
        createdAt: nowMs(),
      })
      .run();

    expect(
      await generateAndStoreSuggestedReplies(
        { db, runtimeOverride: runtime },
        { ...common, stepId: 's5', kind: 'user', status: 'completed', suppressNoop: false },
      ),
    ).toEqual([]);
    expect(called).toBe(false);
  });

  test('fails open gracefully when helper runtime throws or returns malformed text', async () => {
    const db = openMemoryDb();
    const threadId = seedConversation(db);

    const { runtime: badRuntime } = fakeNoToolsRuntime('not valid json at all');
    expect(
      await generateAndStoreSuggestedReplies(
        { db, runtimeOverride: badRuntime },
        {
          threadId,
          stepId: 's-bad',
          kind: 'user',
          status: 'completed',
          suppressNoop: false,
          userPrompt: '请给我一个详细方案',
          assistantText: '我已经整理好了两套详细方案供你对比和选择，请查看下方细节。',
        },
      ),
    ).toEqual([]);

    const { runtime: throwingRuntime } = fakeNoToolsRuntime(() => {
      throw new Error('provider boom');
    });
    expect(
      await generateAndStoreSuggestedReplies(
        { db, runtimeOverride: throwingRuntime },
        {
          threadId,
          stepId: 's-throw',
          kind: 'user',
          status: 'completed',
          suppressNoop: false,
          userPrompt: '请给我一个详细方案',
          assistantText: '我已经整理好了两套详细方案供你对比和选择，请查看下方细节。',
        },
      ),
    ).toEqual([]);
  });

  test('forwards env (e.g. PI_CODING_AGENT_DIR) into no-tools OAR session options', async () => {
    const db = openMemoryDb();
    const threadId = seedConversation(db);
    const { runtime, openedOptions } = fakeNoToolsRuntime('["继续下一步","查看详情"]');

    const replies = await generateAndStoreSuggestedReplies(
      { db, runtimeOverride: runtime },
      {
        threadId,
        stepId: 's-env',
        kind: 'user',
        status: 'completed',
        suppressNoop: false,
        userPrompt: '帮我看一下模型配置',
        assistantText: '我已经整理好两套模型配置方案供你对比，你可以选择其中一套开始执行。',
        env: { PI_CODING_AGENT_DIR: '/tmp/test-pi-agent-dir' },
      },
    );

    expect(replies).toEqual(['继续下一步', '查看详情']);
    expect(openedOptions).toHaveLength(1);
    expect(openedOptions[0]?.env).toEqual({ PI_CODING_AGENT_DIR: '/tmp/test-pi-agent-dir' });
  });

  test('suppresses post-turn suggested replies when assistantText embeds an interactive GenUI cairn.sendPrompt card', async () => {
    const db = openMemoryDb();
    const threadId = seedConversation(db);
    const { runtime, openedOptions } = fakeNoToolsRuntime('["不应生成"]');

    const interactiveGenui = [
      '请对比两套方案并点击下方按钮应用：',
      '```genui',
      '() => <Card><Button onClick={() => cairn.sendPrompt("Apply A")}>应用</Button></Card>',
      '```',
    ].join('\n');

    expect(
      await generateAndStoreSuggestedReplies(
        { db, runtimeOverride: runtime },
        {
          threadId,
          stepId: 's-genui-interactive',
          kind: 'user',
          status: 'completed',
          suppressNoop: false,
          userPrompt: '给出方案对比',
          assistantText: interactiveGenui,
        },
      ),
    ).toEqual([]);
    expect(openedOptions).toHaveLength(0);

    const readonlyGenui = [
      '下面是只读原型对比：',
      '```genui',
      '() => <Card><Text>Read-only preview</Text></Card>',
      '```',
    ].join('\n');

    const readonlyReplies = await generateAndStoreSuggestedReplies(
      { db, runtimeOverride: runtime },
      {
        threadId,
        stepId: 's-genui-readonly',
        kind: 'user',
        status: 'completed',
        suppressNoop: false,
        userPrompt: '给我看原型',
        assistantText: readonlyGenui,
      },
    );
    expect(readonlyReplies).toEqual(['不应生成']);
    expect(openedOptions).toHaveLength(1);
  });

  test('caps parsed replies at QUICK_REPLIES_MAX, forwards cwd & registry, states <= max chars, and logs unusable non-empty output', async () => {
    const db = openMemoryDb();
    const threadId = seedConversation(db);
    const { runtime, openedOptions, prompts } = fakeNoToolsRuntime(
      '["One","Two","Three","Four","Five"]',
    );
    const registry = createCoordinatorRuntimeRegistry({ piRuntime: runtime });

    const replies = await generateAndStoreSuggestedReplies(
      { db, registry },
      {
        threadId,
        stepId: 's-cap-and-forward',
        kind: 'user',
        status: 'completed',
        suppressNoop: false,
        userPrompt: '下一步可以做什么？',
        assistantText: '已完成检查，接下来可以运行回归测试、合并代码或查看日志详情。',
        cwd: '/tmp/suggested-replies-cwd',
      },
    );

    expect(replies).toHaveLength(QUICK_REPLIES_MAX);
    expect(replies).toEqual(['One', 'Two', 'Three']);
    expect(openedOptions[0]?.cwd).toBe('/tmp/suggested-replies-cwd');
    expect(prompts[0]).toContain(`each <= ${QUICK_REPLY_MAX_CHARS} characters`);

    const info = vi.fn();
    const { runtime: badRuntime } = fakeNoToolsRuntime('plain text not json');
    expect(
      await generateAndStoreSuggestedReplies(
        { db, runtimeOverride: badRuntime, logger: { info } },
        {
          threadId,
          stepId: 's-unusable-log',
          kind: 'user',
          status: 'completed',
          suppressNoop: false,
          userPrompt: '请给我建议',
          assistantText: '我已经整理好了两套详细方案供你对比和选择，请查看下方细节。',
        },
      ),
    ).toEqual([]);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ stepId: 's-unusable-log', sample: 'plain text not json' }),
      'post-turn suggested replies returned no usable items',
    );

    info.mockClear();
    const { runtime: emptyRuntime } = fakeNoToolsRuntime('[]');
    expect(
      await generateAndStoreSuggestedReplies(
        { db, runtimeOverride: emptyRuntime, logger: { info } },
        {
          threadId,
          stepId: 's-empty-array',
          kind: 'user',
          status: 'completed',
          suppressNoop: false,
          userPrompt: '请给我建议',
          assistantText: '我已经整理好了两套详细方案供你对比和选择，请查看下方细节。',
        },
      ),
    ).toEqual([]);
    expect(info).not.toHaveBeenCalled();
  });
});
