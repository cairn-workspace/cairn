import { todoRecordSchema } from '@cairn/shared';
import { expect, test } from 'vitest';
import { type StreamQueryEvent, streamEventQueryEffect } from '../src/api/sse-team-events.js';
import { todo } from './helpers.js';

const TEAM = 'team-1';
const doc = todoRecordSchema.parse({
  ...todo(7, 'done'),
  teamId: TEAM,
  projectId: 'project-a',
  title: 'Review the final release',
  latestBuildId: 'build-a',
  createdBy: 'user-1',
  ownerId: null,
  sourceBuildId: null,
  sourceKind: null,
  sourceRef: null,
});
const todoEvent = { type: 'todo', teamId: TEAM, doc } satisfies StreamQueryEvent;
const step = { type: 'step', teamId: TEAM, conversationId: 'build-a', todoId: doc.id, status: 'stopped' } satisfies StreamQueryEvent;
const message = { type: 'message', teamId: TEAM, conversationId: 'build-a', targetId: 'build-next', deliveredFromId: 'build-before', todoId: doc.id } satisfies StreamQueryEvent;
const keys = {
  todos: ['todos', TEAM], tasks: ['tasks', TEAM], todo: ['todo', doc.id], design: ['design', doc.id],
  artifactOf: ['artifact-of', 'att-1'], artifacts: ['artifacts', TEAM, 'current'],
  usage: ['usage', 'build-a'],
  messages: ['messages', 'build-a', 'pages'], target: ['messages', 'build-next', 'pages'],
  source: ['messages', 'build-before', 'pages'], title: ['search', 'release'],
  otherTitle: ['search', 'unrelated'], by: ['search', 'by:alice'],
  pr: ['search', 'pr:42'], otherPr: ['search', 'pr:99'],
  notifications: ['notifications', TEAM], chiefThreads: ['chiefThreads', TEAM], chief: ['chief', TEAM],
  chiefThread: ['chiefThread', TEAM, 'chief-a'], projects: ['projects', TEAM],
  machines: ['machines', TEAM], computers: ['computers', TEAM, 1], routing: ['model-routing', TEAM],
  schedules: ['schedules'], session: ['session'],
  oarSession: ['oar-session', 'build-a'], otherOarSession: ['oar-session', 'build-z'],
  taskModel: ['task-model', doc.id, TEAM], otherTaskModel: ['task-model', 'todo-z', TEAM],
  sessionModel: ['session-model', 'build-a', TEAM], otherSessionModel: ['session-model', 'build-z', TEAM],
};

type Key = keyof typeof keys;
const cases: { event: StreamQueryEvent; cancel: Key[]; stale?: Key[] }[] = [
  { event: todoEvent, cancel: ['todos', 'tasks', 'artifacts', 'todo', 'design', 'messages', 'title', 'schedules', 'oarSession', 'taskModel', 'sessionModel'], stale: ['otherTitle', 'by', 'pr', 'otherPr'] },
  { event: step, cancel: ['todo', 'design', 'artifactOf', 'messages'] },
  { event: message, cancel: ['todo', 'design', 'artifactOf', 'artifacts', 'messages', 'source', 'target'] },
  { event: { type: 'notification', teamId: TEAM }, cancel: ['notifications', 'chiefThreads', 'chief'] },
  { event: { type: 'machine_presence', teamId: TEAM }, cancel: ['machines', 'computers', 'routing', 'chief', 'chiefThreads', 'todos', 'tasks', 'todo', 'oarSession', 'otherOarSession'] },
  { event: { type: 'machine_presence', teamId: TEAM, facets: ['online'] }, cancel: ['machines', 'computers', 'routing', 'chief', 'chiefThreads', 'todos', 'tasks', 'todo', 'oarSession', 'otherOarSession'] },
  { event: { type: 'machine_presence', teamId: TEAM, facets: ['desktop'] }, cancel: ['machines', 'computers'] },
  { event: { type: 'computer.state', teamId: TEAM }, cancel: ['computers'] },
  { event: { type: 'chief.updated', teamId: TEAM }, cancel: ['chiefThreads', 'chief', 'chiefThread', 'artifacts'] },
  { event: { type: 'project.updated', teamId: TEAM, projectId: 'project-a' }, cancel: ['projects', 'chiefThreads', 'chief', 'chiefThread', 'todos', 'tasks', 'artifacts', 'schedules'] },
  { event: { type: 'todo.deleted', teamId: TEAM, todoId: doc.id }, cancel: ['todos', 'tasks', 'artifacts', 'todo', 'design', 'taskModel', 'schedules', 'title', 'otherTitle', 'by', 'pr', 'otherPr'] },
];

test.each(cases)('$event.type event × query key', ({ event, cancel, stale = [] }) => {
  for (const name of Object.keys(keys) as Key[]) {
    const expected = cancel.includes(name) ? 'cancel' : stale.includes(name) ? 'stale' : 'ignore';
    expect(streamEventQueryEffect(event, keys[name]), name).toBe(expected);
  }
});

test.each([
  ['proved unrelated title', { ...todoEvent, previous: doc }, ['search', 'unrelated'], undefined, 'ignore'],
  ['new task cannot have an earlier title', { ...todoEvent, doc: { ...doc, v: 1 } }, ['search', 'unrelated'], undefined, 'ignore'],
  ['renamed out of the result', todoEvent, ['search', 'old title'], { todos: [{ id: doc.id }] }, 'cancel'],
  ['prior title matches', { ...todoEvent, previous: { ...doc, title: 'old title' } }, ['search', 'old title'], undefined, 'cancel'],
  ['status and title match', todoEvent, ['search', 'is:done RELEASE'], undefined, 'cancel'],
  ['status and title exclude', { ...todoEvent, previous: doc }, ['search', 'is:running release'], undefined, 'ignore'],
  ['invalid positive filter', todoEvent, ['search', 'pr:none'], undefined, 'ignore'],
  ['other team', todoEvent, ['todos', 'team-b'], undefined, 'ignore'],
  ['other todo', todoEvent, ['todo', 'todo-b'], undefined, 'ignore'],
  ['other conversation', step, ['messages', 'build-b', 'pages'], undefined, 'ignore'],
  ['Coordinator terminal', { ...step, conversationId: 'chief-a' }, ['chief', TEAM, 'chief-a'], undefined, 'cancel'],
  ['Coordinator terminal refreshes other channel settings', { ...step, conversationId: 'chief-a' }, ['chief', TEAM, 'chief-b'], undefined, 'cancel'],
  ['Coordinator claim', { ...step, conversationId: 'chief-a', status: 'claimed' }, ['messages', 'chief-a', 'pages'], undefined, 'cancel'],
  ['Coordinator saved question', { ...message, conversationId: 'chief-a', targetId: 'chief-a' }, ['tasks', TEAM], undefined, 'cancel'],
  ['Coordinator chat file refreshes 成果', { type: 'message', teamId: TEAM, conversationId: 'chief-a', targetId: 'chief-a' }, ['artifacts', TEAM, 'current'], undefined, 'cancel'],
  ['other team chat file', { type: 'message', teamId: 'team-b', conversationId: 'chief-a', targetId: 'chief-a' }, ['artifacts', TEAM, 'current'], undefined, 'ignore'],
  ['machine presence refreshes model sources', { type: 'machine_presence', teamId: TEAM }, ['model-sources', TEAM], undefined, 'cancel'],
  ['reconnect', { type: 'reconnect' }, ['session'], undefined, 'cancel'],
  ['reconcile search', { type: 'reconcile', teamId: TEAM }, ['search', 'release'], undefined, 'cancel'],
  ['reconcile ignores session', { type: 'reconcile', teamId: TEAM }, ['session'], undefined, 'ignore'],
] as const)('%s', (_scenario, event, key, data, expected) => {
  expect(streamEventQueryEffect(event, key, data)).toBe(expected);
});
