import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import { attachment as attachmentTable, build as buildTable } from '../src/db/schema.js';
import { backfillInfoReportVersions } from '../src/services/coordinator/info-handoff.js';
import { artifactOfAttachment } from '../src/services/tasks/artifact-versions.js';
import { bootServer, req } from './helpers.js';

const servers: Array<ReturnType<typeof bootServer>> = [];
afterAll(() => {
  for (const server of servers) server.dispose();
});

function seedLegacyInfoReport(
  server: ReturnType<typeof bootServer>,
  input: { id: string; buildId: string; todoId: string; report: string; createdAt: number },
): string {
  const storageKey = `${server.team.id}/${input.id}.md`;
  const path = join(server.attachmentsDir, storageKey);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, input.report, 'utf8');
  const sha256 = createHash('sha256').update(input.report, 'utf8').digest('hex');
  server.db
    .insert(attachmentTable)
    .values({
      id: input.id,
      teamId: server.team.id,
      todoId: input.todoId,
      sha256,
      createdBy: server.user.id,
      fileName: 'report.md',
      mimeType: 'text/markdown',
      sizeBytes: Buffer.byteLength(input.report, 'utf8'),
      storageKey,
      grantId: `report-${input.buildId}`,
      scope: 'message',
      status: 'ready',
      createdAt: input.createdAt,
    })
    .run();
  server.db
    .update(buildTable)
    .set({ reportAttachmentId: input.id })
    .where(eq(buildTable.id, input.buildId))
    .run();
  return input.id;
}

describe('info report design versioning', () => {
  test('backfillInfoReportVersions backfills legacy info reports idempotently in build order', async () => {
    const server = bootServer();
    servers.push(server);
    const project = await req(server.app, 'POST', '/api/projects', { name: 'legacy-reports' });
    const projectId = ((await project.json()) as { id: string }).id;
    const createdTodo = await req(server.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'Legacy research',
      spec: 'Write report',
      output: 'info',
    });
    const todoId = ((await createdTodo.json()) as { id: string }).id;
    server.db
      .insert(buildTable)
      .values([
        {
          id: 'legacy-build-1',
          todoId,
          withPlan: false,
          triggerSource: 'user',
          changes: null,
          createdAt: 1000,
        },
        {
          id: 'legacy-build-2',
          todoId,
          withPlan: false,
          triggerSource: 'user',
          changes: null,
          createdAt: 2000,
        },
      ])
      .run();

    const att1 = seedLegacyInfoReport(server, {
      id: 'legacy-att-1',
      buildId: 'legacy-build-1',
      todoId,
      report: '# Legacy 1\n',
      createdAt: 1000,
    });
    const att2 = seedLegacyInfoReport(server, {
      id: 'legacy-att-2',
      buildId: 'legacy-build-2',
      todoId,
      report: '# Legacy 2\n',
      createdAt: 2000,
    });

    const backfilled = backfillInfoReportVersions(server.db, server.attachmentsDir);
    expect(backfilled).toBe(2);

    expect(artifactOfAttachment(server.db, server.team.id, att1)).toMatchObject({
      todoId,
      fileName: 'report.md',
      kind: 'document',
      versionSeq: 1,
      versionCount: 2,
    });
    expect(artifactOfAttachment(server.db, server.team.id, att2)).toMatchObject({
      todoId,
      fileName: 'report.md',
      kind: 'document',
      versionSeq: 2,
      versionCount: 2,
    });

    expect(backfillInfoReportVersions(server.db, server.attachmentsDir)).toBe(0);
  });
});
