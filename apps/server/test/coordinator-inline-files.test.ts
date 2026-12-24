import { afterEach, describe, expect, test } from 'vitest';
import { chief as chiefTable, chiefThread as chiefThreadTable } from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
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

describe('Coordinator MCP omits attach_file', () => {
  test('Coordinator MCP host does not offer attach_file and retains read-only attachment', async () => {
    const { s, coordSession } = await setup();
    const tools = testCoordinatorMcpTools(s, {
      threadId: 'chief-t1',
      sessionId: coordSession.id,
    });
    expect(tools.find((candidate) => candidate.name === 'attach_file')).toBeUndefined();
    expect(tools.find((candidate) => candidate.name === 'read_attachment')).toBeDefined();
  });
});
