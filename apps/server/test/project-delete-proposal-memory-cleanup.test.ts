import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { LEGACY_APPROVAL_LABELS } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { chief, chiefThread, project as projectTable } from '../src/db/schema.js';
import { answerProposal } from '../src/services/actions/action-proposals.js';
import { executeAction } from '../src/services/actions/action-registry.js';
import { bootServer, req } from './helpers.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function setupWorld() {
  const root = makeTempDir('cairn-pdel-mem-');
  const dataDir = join(root, 'custom-data');
  const reposDir = join(root, 'nested', 'repos');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(reposDir, { recursive: true });
  const s = bootServer({ dataDir, reposDir });
  s.db
    .insert(chief)
    .values({ id: 'chief-a', userId: s.user.id, teamId: s.team.id, createdAt: 1 })
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: 'thread-a',
      chiefId: 'chief-a',
      userId: s.user.id,
      teamId: s.team.id,
      title: 'thread-a',
      createdAt: 1,
      updatedAt: 1,
      sessionId: 'thread-a',
      sessionOpenedAt: 1,
    })
    .run();
  return { ...s, dataDir, reposDir };
}

function projectMemoryDir(dataDir: string, teamId: string, projectId: string): string {
  return resolve(dataDir, 'memory', 'teams', teamId, 'projects', projectId);
}

describe('project.delete memory directory cleanup', () => {
  test('approved project.delete proposal removes project memory directory under dataDir', () => {
    const s = setupWorld();
    const projectId = 'proj-proposal-cleanup';
    s.db
      .insert(projectTable)
      .values({ id: projectId, teamId: s.team.id, name: 'Cleanup Proposal Project' })
      .run();
    const memDir = projectMemoryDir(s.dataDir, s.team.id, projectId);
    mkdirSync(memDir, { recursive: true });
    writeFileSync(join(memDir, 'MEMORY.md'), '# Project notes\n', 'utf8');
    expect(existsSync(memDir)).toBe(true);

    const proposed = executeAction(
      { db: s.db, reposDir: s.reposDir, dataDir: s.dataDir },
      {
        id: 'project.delete',
        input: { projectId },
        actor: 'coordinator',
        surface: 'coordinator',
        teamId: s.team.id,
        threadId: 'thread-a',
        scopeProjectId: null,
      },
    );
    expect(proposed.status).toBe('pending');
    if (proposed.status !== 'pending') throw new Error('expected pending proposal');

    const answered = answerProposal(
      {
        db: s.db,
        reposDir: s.reposDir,
        dataDir: s.dataDir,
        hub: s.ctx.hub,
        user: s.user,
      },
      {
        proposalId: proposed.proposalId,
        teamId: s.team.id,
        decision: 'allow-once',
        decidedBy: s.user.id,
        viaCard: true,
      },
    );

    expect(answered.status).toBe('executed');
    expect(existsSync(memDir)).toBe(false);
  });

  test('HTTP DELETE /api/projects/:id removes project memory directory when dataDir differs from dirname(reposDir)', async () => {
    const s = setupWorld();
    const projectId = 'proj-http-cleanup';
    s.db
      .insert(projectTable)
      .values({ id: projectId, teamId: s.team.id, name: 'Cleanup HTTP Project' })
      .run();
    const memDir = projectMemoryDir(s.dataDir, s.team.id, projectId);
    mkdirSync(memDir, { recursive: true });
    writeFileSync(join(memDir, 'MEMORY.md'), '# Direct delete notes\n', 'utf8');
    expect(existsSync(memDir)).toBe(true);

    const res = await req(s.app, 'DELETE', `/api/projects/${projectId}`);
    expect(res.status).toBe(204);
    expect(existsSync(memDir)).toBe(false);
  });

  test('HTTP approval card answer for project.delete removes project memory directory under dataDir', async () => {
    const s = setupWorld();
    const projectId = 'proj-card-proposal-cleanup';
    s.db
      .insert(projectTable)
      .values({ id: projectId, teamId: s.team.id, name: 'Cleanup Card Proposal Project' })
      .run();
    const memDir = projectMemoryDir(s.dataDir, s.team.id, projectId);
    mkdirSync(memDir, { recursive: true });
    writeFileSync(join(memDir, 'MEMORY.md'), '# Card route notes\n', 'utf8');
    expect(existsSync(memDir)).toBe(true);

    const proposed = executeAction(
      { db: s.db, reposDir: s.reposDir, dataDir: s.dataDir },
      {
        id: 'project.delete',
        input: { projectId },
        actor: 'coordinator',
        surface: 'coordinator',
        teamId: s.team.id,
        threadId: 'thread-a',
        scopeProjectId: null,
      },
    );
    expect(proposed.status).toBe('pending');
    if (proposed.status !== 'pending') throw new Error('expected pending proposal');

    const res = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/chief/threads/thread-a/questions/approval-${proposed.proposalId}/answer`,
      { answers: [{ header: '审批', choices: [LEGACY_APPROVAL_LABELS.approve] }] },
    );
    expect(res.status).toBe(200);
    expect(existsSync(memDir)).toBe(false);
  });
});
