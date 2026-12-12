import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  attachment as attachmentTable,
  chief as chiefTable,
  chiefThread as chiefThreadTable,
} from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes-oar-streams.js';
import { bootServer, type TestServer } from './helpers.js';
import { testCoordinatorMcpTools } from './oar-coordinator-mcp-tools.js';

let server: TestServer | null = null;
afterEach(() => {
  server?.dispose();
  server = null;
});

async function setup() {
  const s = bootServer();
  server = s;
  s.db
    .insert(chiefTable)
    .values({ id: 'c1', userId: s.user.id, teamId: s.team.id, createdAt: 1 })
    .run();
  s.db
    .insert(chiefThreadTable)
    .values({
      id: 'chief-t1',
      chiefId: 'c1',
      userId: s.user.id,
      teamId: s.team.id,
      title: 'inline files',
      createdAt: 2,
      updatedAt: 2,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: 2,
    })
    .run();
  const coordSession = await oarStreamStoreOf(s.ctx).createSession({
    teamId: s.team.id,
    kind: 'coordinator',
    runtime: 'pi',
  });
  return { s, coordSession };
}

describe('Coordinator live attach_file MCP tool', () => {
  test('is offered by the Coordinator MCP host, stores the bytes, and shows the attachment inline', async () => {
    const { s, coordSession } = await setup();
    const tools = testCoordinatorMcpTools(s, {
      threadId: 'chief-t1',
      sessionId: coordSession.id,
    });
    const tool = tools.find((candidate) => candidate.name === 'attach_file');
    expect(tool).toBeDefined();

    const result = (await tool!.invoke({
      fileName: 'notes.md',
      content: '# Notes\nhello\n',
      caption: 'Notes',
    })) as { id: string; key: string; token: string; shownInline: boolean };

    expect(result.shownInline).toBe(true);
    expect(result.token).toBe(`![Notes](attachment:${result.key})`);
    const row = s.db.select().from(attachmentTable).where(eq(attachmentTable.id, result.id)).get();
    expect(row).toMatchObject({
      teamId: s.team.id,
      fileName: 'notes.md',
      storageKey: result.key,
      status: 'ready',
    });
    expect(readFileSync(join(s.attachmentsDir, result.key), 'utf8')).toBe('# Notes\nhello\n');
  });
});
