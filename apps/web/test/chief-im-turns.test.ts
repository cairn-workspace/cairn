import { describe, expect, test } from 'vitest';
import { mapChiefStream, type MessageRow } from '../src/api/mappers.js';
import type { ChiefStreamItem } from '../src/types/records.js';
import { parseAttachmentTokens, splitDraft } from '../src/overlay/attachment-paste.js';

const NOW = 1_795_900_000_000;

function row(
  id: string,
  role: MessageRow['role'],
  content: unknown,
  createdAt = NOW,
  origin?: MessageRow['origin'],
): MessageRow {
  return {
    id,
    role,
    content,
    createdAt,
    ...(origin === undefined ? {} : { origin }),
  };
}

const wakeEcho = (stepId: string, platform: string, at = NOW + 1): MessageRow =>
  row(
    `user-${stepId}`,
    'user',
    `[wake:wake] provenance=im:${platform}:conn-1:chat-1\n主人通过 ${platform} 私聊收到 Ian 的消息。请直接回复对方，回复会发回同一个聊天。\n\n你好`,
    at,
    'task-prompt',
  );

const userItems = (items: ChiefStreamItem[]) =>
  items.filter((item): item is Extract<ChiefStreamItem, { kind: 'user' }> => item.kind === 'user');

describe('IM turns in the Coordinator chat', () => {
  test('the message the owner sent from WeChat renders as their bubble with its channel', () => {
    const items = mapChiefStream([
      row('im-wechat-step-1', 'user', '你好', NOW, 'user'),
      wakeEcho('step-1', 'wechat'),
      row('msg-step-1-1', 'assistant', [{ type: 'text', text: '收到' }], NOW + 2),
    ]);
    expect(userItems(items)).toMatchObject([{ text: '你好', channel: 'wechat' }]);
  });

  test('the answer the owner got in WeChat shows in the same thread', () => {
    const items = mapChiefStream([
      row('im-wechat-step-1', 'user', '你好', NOW, 'user'),
      wakeEcho('step-1', 'wechat'),
      row('msg-step-1-1', 'assistant', [{ type: 'text', text: '构建是绿的。' }], NOW + 2),
    ]);
    expect(items.filter((item) => item.kind === 'robot')).toMatchObject([
      { markdown: '构建是绿的。' },
    ]);
  });

  test('an inbound photo travels with the bubble as an attachment tile', () => {
    const items = mapChiefStream([
      row(
        'im-slack-step-2',
        'user',
        '![photo.jpg](attachment:team-1/a.jpg)\n看看这个',
        NOW,
        'user',
      ),
    ]);
    const [owner] = userItems(items);
    const split = splitDraft(owner?.text ?? '');
    expect(split.text.trim()).toBe('看看这个');
    expect(parseAttachmentTokens(split.tokens.join('\n'))).toEqual([
      { name: 'photo.jpg', key: 'team-1/a.jpg' },
    ]);
  });

  test('a wake that did not come from IM stays a silent event turn', () => {
    const items = mapChiefStream([
      row('user-step-watch', 'user', '[wake:failed] provenance=watch:todo-1\n检查失败', NOW, 'task-prompt'),
      row('msg-step-watch-1', 'assistant', '正在检查。', NOW + 1),
    ]);
    expect(items).toEqual([]);
  });

  test('a task prompt echo without a channel stays plain plumbing', () => {
    const items = mapChiefStream([
      row('user-step-task', 'user', '写 CONTRIBUTING.md', NOW, 'task-prompt'),
      row('msg-step-task-1', 'assistant', '已创建任务', NOW + 1),
    ]);
    expect(userItems(items)).toHaveLength(0);
    expect(items).toMatchObject([{ kind: 'robot', markdown: '已创建任务' }]);
  });
});
