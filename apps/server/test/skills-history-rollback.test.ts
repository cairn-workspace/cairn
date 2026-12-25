import { statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { bootServer } from './helpers.js';

const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

describe('skills pre-update history snapshots and reversible rollback (#7118)', () => {
  test('snapshots before update, lists versions, rolls back reversibly with executable mode intact', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const teamId = s.team.id;

    const createRes = await s.app.request(`/api/skills?teamId=${teamId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'deploy-helper',
        description: 'v1 deploy helper',
        files: [
          {
            path: 'SKILL.md',
            content: '---\nname: deploy-helper\ndescription: v1 deploy helper\n---\n\n# V1\n',
          },
          {
            path: 'scripts/run.sh',
            content: '#!/usr/bin/env bash\necho v1\n',
            executable: true,
          },
        ],
      }),
    });
    expect(createRes.status).toBe(201);

    const updateRes = await s.app.request(`/api/teams/${teamId}/skills/deploy-helper`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'deploy-helper',
        description: 'v2 deploy helper',
        files: [
          {
            path: 'SKILL.md',
            content: '---\nname: deploy-helper\ndescription: v2 deploy helper\n---\n\n# V2\n',
          },
          {
            path: 'scripts/run.sh',
            content: '#!/usr/bin/env bash\necho v2\n',
            executable: true,
          },
        ],
      }),
    });
    expect(updateRes.status).toBe(200);

    const listRes = await s.app.request(`/api/skills?teamId=${teamId}`);
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as Array<{ id: string }>;
    expect(listed.some((item) => item.id === '.history')).toBe(false);

    const versionsRes = await s.app.request(`/api/teams/${teamId}/skills/deploy-helper/versions`);
    expect(versionsRes.status).toBe(200);
    const versionsBody = (await versionsRes.json()) as {
      skillId: string;
      versions: Array<{ versionId: string; createdAt: number; fileNames: string[] }>;
    };
    expect(versionsBody.skillId).toBe('deploy-helper');
    expect(versionsBody.versions.length).toBe(1);
    const v1Id = versionsBody.versions[0]?.versionId;
    expect(v1Id).toBeTruthy();

    const rollbackRes = await s.app.request(`/api/teams/${teamId}/skills/deploy-helper/rollback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ versionId: v1Id }),
    });
    expect(rollbackRes.status).toBe(200);
    const rolled = (await rollbackRes.json()) as {
      id: string;
      description: string;
      rolledBackTo: string;
      backupVersionId: string;
    };
    expect(rolled.description).toBe('v1 deploy helper');
    expect(rolled.rolledBackTo).toBe(v1Id);
    expect(rolled.backupVersionId).toBeTruthy();

    const fileRes = await s.app.request(
      `/api/teams/${teamId}/skills/deploy-helper/file?fileName=scripts/run.sh`,
    );
    expect(fileRes.status).toBe(200);
    expect(((await fileRes.json()) as { content: string }).content).toContain('echo v1');

    const mode = statSync(join(s.ctx.skillsDir, 'deploy-helper', 'scripts', 'run.sh')).mode;
    expect(mode & 0o111).not.toBe(0);

    const undoRes = await s.app.request(`/api/teams/${teamId}/skills/deploy-helper/rollback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ versionId: rolled.backupVersionId }),
    });
    expect(undoRes.status).toBe(200);
    const undone = (await undoRes.json()) as { description: string };
    expect(undone.description).toBe('v2 deploy helper');
  });
});
