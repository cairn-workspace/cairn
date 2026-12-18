import { expect, test } from 'vitest';
import {
  CONVERSATION_PARAMS,
  projectSwitchSearch,
  withoutConversationParams,
} from '../src/board/conversation-params.js';

test('switching project drops every conversation-scoped param and keeps global ones', () => {
  const search = new URLSearchParams({
    scenario: 'home-c',
    project: 'p1',
    chat: '1',
    task: 'T1',
    pane: 'tasks',
    thread: 'th',
    msg: 'm1',
    memories: '1',
    artifact: 'a',
  }).toString();
  const params = Object.fromEntries(new URLSearchParams(projectSwitchSearch(search, 'p2')));
  expect(params).toEqual({ scenario: 'home-c', project: 'p2', chat: '1' });
});

test('every conversation param is stripped by the one function', () => {
  const all = new URLSearchParams(CONVERSATION_PARAMS.map((key) => [key, 'x']));
  expect([...withoutConversationParams(all).keys()]).toEqual([]);
});
