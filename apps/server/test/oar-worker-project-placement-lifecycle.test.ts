import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { project } from '../src/db/schema.js';
import { newRecordId } from '../src/lib/ids.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { buildOarWorkerEvent } from '../src/services/oar/oar-worker-dispatch.js';
import { resolveOarWorkerPlacement } from '../src/services/oar/worker-dispatch-event-plan.js';
import { bootServer, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

describe('s114 project worktree placement with pre-dispatch attachment metadata & landingMode', () => {
  test('pre-dispatch grantedAttachmentIds metadata does not drop a github project task into scratch', async () => {
    const s = bootServer({ authToken: 'tok-s114-gh-att' });
    servers.push(s);
    const store = new OarStreamStore({
      db: s.db,
      streamsDir: join(s.reposDir, 'oar-streams'),
    });

    const projectId = newRecordId();
    s.db
      .insert(project)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'cairn-gh-att',
        repoKind: 'github',
        githubRepo: 'xiechimon/cairn',
        localPath: null,
        baseBranch: 'main',
        autonomy: { landingMode: 'main' },
      })
      .run();

    const created = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'claude',
    });
    const sessionId = created.id;

    // Pre-dispatch grantWorkerAttachments writes grantedAttachmentIds BEFORE buildOarWorkerEvent
    store.writeSessionMetadata(sessionId, { grantedAttachmentIds: ['att_1'] });

    const placement = resolveOarWorkerPlacement({ db: s.db, store }, { sessionId, projectId });
    expect(placement).toEqual({
      kind: 'repo-worktree',
      workspace: {
        repoKind: 'github',
        projectId,
        cloneUrl: 'https://github.com/xiechimon/cairn.git',
        baseBranch: 'main',
        landingMode: 'main',
        branch: `cairn/task-${sessionId}`,
      },
    });

    const event = buildOarWorkerEvent(
      {
        db: s.db,
        store,
        secretBox: s.secretBox,
      },
      {
        sessionId,
        runtime: 'claude',
        runEpoch: 1,
        clientMessageId: 'msg-1',
        prompt: 'Inspect the attached screenshot and fix the bug',
        projectId,
        runner: { id: 'machine-runner', name: 'runner' },
      },
    );
    expect(event.workspace).toEqual({
      repoKind: 'github',
      projectId,
      cloneUrl: 'https://github.com/xiechimon/cairn.git',
      baseBranch: 'main',
      landingMode: 'main',
      branch: `cairn/task-${sessionId}`,
    });
  });
});
