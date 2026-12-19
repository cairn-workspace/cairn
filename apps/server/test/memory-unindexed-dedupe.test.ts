import { join } from 'node:path';
import { expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openDbWithHandle } from '../src/db/client.js';
import { agentMemory, project, team } from '../src/db/schema.js';
import { injectMemoryDocuments } from '../src/services/memory/memory.js';
import {
  appendMemoryIndex,
  executeMemoryDocumentTool,
} from '../src/services/memory/memory-documents.js';

const cases = ['same fact', 'same\nmultiline fact'].flatMap((detail) =>
  [
    '',
    Array(200).fill('existing').join('\n'),
    'x'.repeat(25 * 1024),
    '- [old label](standalone%20file.md)',
  ].map((initial) => ({ detail, initial })),
);

test.each(cases)(
  'append reuses matching $detail with index $initial.length',
  ({ detail, initial }) => {
    const dir = makeTestTempDir('unindexed-dedupe-');
    let opened = openDbWithHandle(join(dir, 'memory.sqlite'));
    try {
      const teamId = `${detail}-${initial.length}`;
      const scope = `project-${teamId}`;
      opened.db.insert(team).values({ id: teamId, name: 'team', createdAt: 1 }).run();
      opened.db.insert(project).values({ id: scope, teamId, name: 'project' }).run();
      const owner = { teamId, agentId: 'agent', projectId: scope };
      executeMemoryDocumentTool(opened.db, owner, 'save_memory', {
        scope,
        file: 'standalone file.md',
        content: detail,
      });
      const readIndex = () =>
        executeMemoryDocumentTool(opened.db, owner, 'memories', {
          scope,
          file: 'MEMORY.md',
        }) as { baseVersion: string; content: string };
      executeMemoryDocumentTool(opened.db, owner, 'update_memory', {
        scope,
        file: 'MEMORY.md',
        baseVersion: readIndex().baseVersion,
        content: initial,
      });
      const write = () => appendMemoryIndex(opened.db, owner, 'another title', detail);
      const before = opened.db.select().from(agentMemory).all();
      const result = write();
      const injected = injectMemoryDocuments(opened.db, {
        ...owner,
        projectOnly: true,
        recordUse: false,
      });
      expect(injected.memories[0]!.content).toContain('](standalone%20file.md)');
      expect(result).toEqual(!initial.includes('](standalone%20file.md)'));
      const rows = opened.db.select().from(agentMemory).all();
      if (initial.includes('](standalone%20file.md)')) expect(rows).toEqual(before);
      expect(rows.find((row) => row.layer === 'core' && row.invalidAt === null)!.content).toContain(
        initial,
      );
      expect(rows.filter((row) => row.layer === 'searchable')).toEqual(
        before.filter((row) => row.layer === 'searchable'),
      );
      const version = readIndex().baseVersion;
      const repeated = write();
      expect(repeated).toEqual(false);
      expect(readIndex().baseVersion).toBe(version);
      expect(opened.db.select().from(agentMemory).all()).toEqual(rows);
      opened.close();
      opened = openDbWithHandle(join(dir, 'memory.sqlite'));
      expect(
        injectMemoryDocuments(opened.db, { ...owner, projectOnly: true, recordUse: false })
          .memories[0]!.content,
      ).toContain('](standalone%20file.md)');
    } finally {
      opened.close();
      releaseTestTempDir(dir);
    }
  },
);
