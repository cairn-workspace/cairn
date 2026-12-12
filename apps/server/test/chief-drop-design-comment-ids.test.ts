import { describe, expect, test } from 'vitest';
import { H, registerChiefHarness } from './chief-harness.js';
import { req } from './helpers.js';

registerChiefHarness();

const entryPoints = [
  ['POST /chief/threads', () => `/api/teams/${H.teamId}/chief/threads`],
  ['POST /conversations/:chiefThread/messages', () => `/api/conversations/${H.threadId}/messages`],
] as const;

describe.each(entryPoints)('%s drops designCommentIds', (_name, urlOf) => {
  test('rejects empty content even when designCommentIds is provided', async () => {
    const res = await req(H.s.app, 'POST', urlOf(), {
      content: '',
      designCommentIds: ['comment-1'],
      clientMessageId: 'drop-design-comment-ids-1',
    });
    expect(res.status).toBe(400);
  });

  test('ignores stray designCommentIds when content is present', async () => {
    const res = await req(H.s.app, 'POST', urlOf(), {
      content: 'hello chief',
      designCommentIds: ['comment-1'],
      clientMessageId: 'drop-design-comment-ids-2',
    });
    expect(res.status).toBe(201);
  });
});
