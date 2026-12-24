import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { todo } from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { upsertGithubConnection } from '../src/services/integrations/github-connection.js';
import { buildOarWorkerEventPlan } from '../src/services/oar/oar-worker-dispatch.js';
import { resolveCommitIdentity } from '../src/services/projects/commit-identity.js';
import { bootServer, insertMachine, postProject, req } from './helpers.js';

describe('resolveCommitIdentity', () => {
  test('commits as the connected GitHub account, never the machine login behind the owner name', () => {
    const s = bootServer();
    try {
      s.user.displayName = 'machine-login';
      upsertGithubConnection(
        { db: s.db, box: s.secretBox },
        {
          teamId: s.team.id,
          login: 'octo',
          githubUserId: 42,
          githubName: 'Octo Cat',
          accessToken: 'ghp_x',
          scope: '',
        },
      );
      expect(resolveCommitIdentity({ db: s.db }, s.team.id)).toEqual({
        name: 'Octo Cat',
        email: '42+octo@users.noreply.github.com',
      });
    } finally {
      s.dispose();
    }
  });

  test('without a connection it is the neutral Cairn identity', () => {
    const s = bootServer();
    try {
      s.user.displayName = 'machine-login';
      expect(resolveCommitIdentity({ db: s.db }, s.team.id)).toEqual({
        name: 'Cairn',
        email: 'cairn@localhost',
      });
    } finally {
      s.dispose();
    }
  });

  test('the GitHub App identity wins over a user connection', () => {
    const s = bootServer();
    try {
      const app = { name: 'app[bot]', email: '1+app[bot]@users.noreply.github.com' };
      expect(resolveCommitIdentity({ db: s.db, githubAppIdentity: app }, s.team.id)).toEqual(app);
    } finally {
      s.dispose();
    }
  });
});

describe('the dispatched worker event', () => {
  test('carries the task title and the connected account identity for the daemon to commit with', async () => {
    const s = bootServer();
    try {
      upsertGithubConnection(
        { db: s.db, box: s.secretBox },
        { teamId: s.team.id, login: 'octo', githubUserId: 42, accessToken: 'ghp_x', scope: '' },
      );
      const projectId = await postProject(s.app, 'p-commit-identity');
      const machineId = insertMachine(s, { name: 'identity-host' });
      const store = oarStreamStoreOf(s.ctx);
      const created = await store.createSession({
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'devin',
        machineId,
      });
      const todoRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: 'Fix ghost hover card',
        spec: 'spec',
      });
      const { id: todoId } = (await todoRes.json()) as { id: string };
      s.db.update(todo).set({ latestBuildId: created.id }).where(eq(todo.id, todoId)).run();

      const plan = buildOarWorkerEventPlan(
        { db: s.db, store, secretBox: s.secretBox, dataDir: s.ctx.dataDir, logger: s.ctx.logger },
        {
          sessionId: created.id,
          runtime: 'devin',
          runEpoch: 1,
          clientMessageId: 'cm-identity',
          prompt: '[Forwarded verbatim from the owner]\nGhost card',
          projectId: null,
          runner: { id: machineId, name: 'identity-host' },
        },
      );

      expect(plan.event).toMatchObject({
        taskTitle: 'Fix ghost hover card',
        commitIdentity: { name: 'octo', email: '42+octo@users.noreply.github.com' },
      });
    } finally {
      s.dispose();
    }
  });
});
