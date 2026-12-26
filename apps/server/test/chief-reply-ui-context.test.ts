import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, coordinatorInput } from '../src/db/schema.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { req } from './helpers.js';

registerChiefHarness();

function chiefPrompts(threadId: string): string[] {
  return H.s.db
    .select()
    .from(coordinatorInput)
    .where(eq(coordinatorInput.threadId, threadId))
    .all()
    .map((row) => row.content);
}

describe('ReplyUi hidden replyUiContext metadata', () => {
  test('keeps chief_message.content clean while injecting replyUiContext into coordinator_input', async () => {
    const started = await req(H.s.app, 'POST', `/api/teams/${H.teamId}/chief/threads`, {
      content: '按上面选的配置生成迁移脚本',
      clientMessageId: 'cid-replyui-1',
      replyUiContext: '[ReplyUi state: replicas=3, multiAz=true, region=ap-east-1]',
    });
    expect(started.status).toBe(201);
    const { thread, message } = (await started.json()) as {
      thread: { id: string };
      message: { content: string };
    };
    expect(message.content).toBe('按上面选的配置生成迁移脚本');
    expect(message.content).not.toContain('[ReplyUi state:');

    const stored = H.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, thread.id))
      .all()
      .filter((row) => row.role === 'user');
    expect(stored.map((row) => row.content)).toEqual(['按上面选的配置生成迁移脚本']);

    const [prompt] = chiefPrompts(thread.id);
    expect(prompt).toContain('按上面选的配置生成迁移脚本');
    expect(prompt).toContain('[ReplyUi state: replicas=3, multiAz=true, region=ap-east-1]');

    const followUp = await req(H.s.app, 'POST', `/api/conversations/${thread.id}/messages`, {
      content: '顺便补一份回滚步骤',
      clientMessageId: 'cid-replyui-2',
    });
    expect(followUp.status).toBe(201);
    const followPrompts = chiefPrompts(thread.id);
    expect(followPrompts.at(-1)).toBe('顺便补一份回滚步骤');
    expect(followPrompts.at(-1)).not.toContain('[ReplyUi state:');
  });

  test('rejects oversized replyUiContext over 600 chars with HTTP 400', async () => {
    const res = await req(H.s.app, 'POST', `/api/teams/${H.teamId}/chief/threads`, {
      content: '测试超长元数据',
      clientMessageId: 'cid-replyui-too-long',
      replyUiContext: 'x'.repeat(601),
    });
    expect(res.status).toBe(400);
  });
});
