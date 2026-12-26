import { createProjectCardOf } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, project } from '../src/db/schema.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { handleCreateProject } from '../src/services/coordinator/oar-coordinator-mcp-query.js';
import { answerCreateProjectCard } from '../src/services/coordinator/project-create-cards.js';
import { bootServer, seedRoute } from './helpers.js';

function makeSeededRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

function setupCoordinatorWorld() {
  const s = bootServer();
  seedRoute(s, 'coordinator');
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const thread = coordinatorThreadRow({ db: s.db, hub: s.hub, user: s.user }, chiefRow);
  const mcpDeps = {
    db: s.db,
    store: {} as never,
    machineHub: {
      connectionId: () => undefined,
      isConnected: () => false,
      onDisconnect: () => () => {},
      sendToMachine: () => false,
    },
    secretBox: s.ctx.secretBox,
    hub: s.hub,
    convHub: s.ctx.convHub,
    user: s.user,
    teamId: s.team.id,
    sessionId: 'coord-sess-1',
    threadId: thread.id,
    attachmentsDir: s.ctx.attachmentsDir,
  };
  const answerDeps = {
    ...s.svc,
    db: s.db,
    box: s.ctx.secretBox,
    hub: s.hub,
    convHub: s.ctx.convHub,
    reposDir: s.ctx.reposDir,
    attachmentsDir: s.ctx.attachmentsDir,
    homeDir: s.ctx.homeDir,
    dataDir: s.ctx.dataDir,
    skillsDir: s.ctx.skillsDir,
    resolveWorkspacesDir: () => s.ctx.workspacesDir,
    oauthClient: s.ctx.oauthClient,
  };
  return { s, thread, mcpDeps, answerDeps };
}

describe('create_project confirmation card', () => {
  test('posts a waiting card without creating any project, enforces owner approval, and isolates sibling cards', async () => {
    const { s, thread, mcpDeps, answerDeps } = setupCoordinatorWorld();

    // Calling create_project must NOT insert a project row.
    const alpha = await handleCreateProject(mcpDeps, {
      name: 'Alpha',
      description: 'Need a workspace for Alpha docs',
    });
    expect(alpha.ok).toBe(true);
    expect(alpha.pending).toBe(true);
    expect(alpha.status).toBe('waiting');
    expect(typeof alpha.requestId).toBe('string');

    // Duplicate call for same suggested name returns the same waiting card.
    const alphaDup = await handleCreateProject(mcpDeps, { name: 'alpha' });
    expect(alphaDup.requestId).toBe(alpha.requestId);

    // Sibling card Beta (multi-entity negative control).
    const beta = await handleCreateProject(mcpDeps, { name: 'Beta' });
    expect(beta.requestId).not.toBe(alpha.requestId);
    expect(s.db.select().from(project).all()).toHaveLength(0);

    // Declining Alpha leaves Beta waiting and creates 0 projects.
    const declined = await answerCreateProjectCard(
      answerDeps,
      s.team.id,
      { decision: 'cancel', requestId: alpha.requestId as string },
      null,
    );
    expect(declined.status).toBe('declined');
    const betaRow = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, beta.requestId as string))
      .get();
    expect(createProjectCardOf(betaRow?.content)?.status).toBe('waiting');
    expect(s.db.select().from(project).all()).toHaveLength(0);

    // Approving Beta with a renamed title creates only Beta (not Alpha).
    const created = await answerCreateProjectCard(
      answerDeps,
      s.team.id,
      { decision: 'create', requestId: beta.requestId as string, name: 'Beta Renamed' },
      null,
    );
    expect(created.status).toBe('created');
    expect(created.created?.projectName).toBe('Beta Renamed');
    const allProjects = s.db.select().from(project).all();
    expect(allProjects).toHaveLength(1);
    expect(allProjects[0]?.name).toBe('Beta Renamed');
    expect(allProjects[0]?.id).toBe(created.created?.projectId);

    // Duplicate approval returns 409 and never creates a second project.
    await expect(
      answerCreateProjectCard(
        answerDeps,
        s.team.id,
        { decision: 'create', requestId: beta.requestId as string, name: 'Beta Twice' },
        null,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(s.db.select().from(project).all()).toHaveLength(1);
    expect(thread.id).toBeTruthy();
  });

  test('restricted repository fields are rejected on create_project MCP call without creating a card or project', async () => {
    const { s, mcpDeps } = setupCoordinatorWorld();
    const res = await handleCreateProject(mcpDeps, {
      name: 'SecretRepo',
      githubRepo: 'org/repo',
    });
    expect(res.ok).toBe(false);
    expect(res.restricted).toBe(true);
    expect(s.db.select().from(project).all()).toHaveLength(0);
  });

  test('50-seed randomized interleavings never create a project without approval or more than once per card', async () => {
    for (let seed = 1; seed <= 50; seed += 1) {
      const rng = makeSeededRng(seed);
      const { s, mcpDeps, answerDeps } = setupCoordinatorWorld();
      let requestId: string | null = null;
      let ownerApproved = false;
      let status: 'none' | 'waiting' | 'created' | 'declined' = 'none';

      const steps = 6;
      for (let i = 0; i < steps; i += 1) {
        const actions =
          status === 'none'
            ? (['post'] as const)
            : status === 'waiting'
              ? (['dupPost', 'approve', 'decline'] as const)
              : status === 'declined'
                ? (['approve', 'declineAgain'] as const)
                : (['retryApprove'] as const);
        const action = actions[Math.floor(rng() * actions.length)]!;

        if (action === 'post') {
          const posted = await handleCreateProject(mcpDeps, { name: `Proj-${seed}` });
          requestId = posted.requestId as string;
          status = 'waiting';
        } else if (action === 'dupPost' && requestId) {
          const dup = await handleCreateProject(mcpDeps, { name: `Proj-${seed}` });
          expect(dup.requestId).toBe(requestId);
        } else if (action === 'approve' && requestId) {
          ownerApproved = true;
          await answerCreateProjectCard(
            answerDeps,
            s.team.id,
            { decision: 'create', requestId, name: `Proj-${seed}` },
            null,
          );
          status = 'created';
        } else if (action === 'decline' && requestId) {
          await answerCreateProjectCard(
            answerDeps,
            s.team.id,
            { decision: 'cancel', requestId },
            null,
          );
          status = 'declined';
        } else if ((action === 'declineAgain' || action === 'retryApprove') && requestId) {
          await expect(
            answerCreateProjectCard(
              answerDeps,
              s.team.id,
              action === 'retryApprove'
                ? { decision: 'create', requestId, name: `Proj-${seed}` }
                : { decision: 'cancel', requestId },
              null,
            ),
          ).rejects.toMatchObject({ status: 409 });
        }

        const count = s.db.select().from(project).all().length;
        expect(count).toBeLessThanOrEqual(1);
        if (!ownerApproved) expect(count).toBe(0);
      }
      s.dispose();
    }
  });
});
