import { AGENT_TOOL_DEFAULTS, missingMergeTools } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, expect, test } from 'vitest';
import { todo } from '../src/db/schema.js';
import { seedDefaultRouting } from '../src/services/providers/routing-migration.js';
import { workPolicyFor } from '../src/services/providers/routing-rules.js';
import {
  bootServer,
  insertClaudeSubscription,
  insertMachine,
  postProject,
  subscriptionClaudeReport,
  type TestServer,
} from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

test('a fresh install with a Claude Code Runner: the task merges without setup and gets only the default tools', async () => {
  const s = bootServer();
  insertClaudeSubscription(s);
  servers.push(s);
  seedDefaultRouting(s.db);
  insertMachine(s, { claudeCodeReport: subscriptionClaudeReport });
  const projectId = await postProject(s.app);
  const todoRes = await s.app.request(`/api/projects/${projectId}/todos`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'fresh', spec: 'S' }),
  });
  const { id: todoId } = (await todoRes.json()) as { id: string };
  const row = s.db.select().from(todo).where(eq(todo.id, todoId)).get();
  if (row === undefined) throw new Error('fixture todo missing');
  const policy = workPolicyFor(s.db, row.teamId, 'session');
  expect(missingMergeTools(policy.tools)).toEqual([]);
  expect(policy).toMatchObject({
    tools: [...AGENT_TOOL_DEFAULTS],
    secrets: [],
    skillsAllowlist: null,
  });
});
