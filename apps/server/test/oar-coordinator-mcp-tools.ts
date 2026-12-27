import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import type { TestServer } from './helpers.js';

export function testCoordinatorMcpTools(
  s: TestServer,
  opts: {
    threadId?: string | null;
    projectId?: string | null;
    sessionId?: string;
    turnPrompt?: string | null;
    turnOwnerMessageIds?: () => readonly string[];
    askUserParkMs?: number;
  } = {},
) {
  return buildCoordinatorMcpTools({
    db: s.db,
    store: oarStreamStoreOf(s.ctx),
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    convHub: s.convHub,
    hub: s.hub,
    user: s.user,
    dataDir: s.dataDir,
    teamId: s.team.id,
    sessionId: opts.sessionId ?? 'coord-session-test',
    threadId: opts.threadId ?? null,
    projectId: opts.projectId ?? null,
    attachmentsDir: s.attachmentsDir,
    reposDir: s.reposDir,
    ...(opts.askUserParkMs !== undefined ? { askUserParkMs: opts.askUserParkMs } : {}),
    ...(opts.turnPrompt !== undefined ? { turnPrompt: () => opts.turnPrompt ?? null } : {}),
    ...(opts.turnOwnerMessageIds !== undefined
      ? { turnOwnerMessageIds: opts.turnOwnerMessageIds }
      : {}),
  });
}

export function testCoordinatorMcpTool(
  s: TestServer,
  name: string,
  opts: Parameters<typeof testCoordinatorMcpTools>[1] = {},
) {
  const tool = testCoordinatorMcpTools(s, opts).find((entry) => entry.name === name);
  if (tool === undefined) throw new Error(`${name} is not offered`);
  return tool;
}
