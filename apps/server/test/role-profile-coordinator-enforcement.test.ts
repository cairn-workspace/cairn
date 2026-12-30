import { type AgentRole, roleHasCapability } from '@cairn/oar-runtime';
import { DUNE_ROLES } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  buildCoordinatorCommunicationTools,
  type CommunicationToolDeps,
  createReplyToOwnerTool,
} from '../src/services/coordinator/communication-tools.js';
import {
  type CoordinatorDispatchRuntime,
  handleDispatchTask,
  handleShipTask,
  handleSteerTask,
  handleStopTask,
} from '../src/services/coordinator/oar-coordinator-mcp-dispatch.js';
import { handleAskUser } from '../src/services/coordinator/oar-coordinator-mcp-query.js';
import { handleCompleteTask } from '../src/services/coordinator/oar-coordinator-mcp-task-control.js';
import type { CoordinatorMcpDeps } from '../src/services/coordinator/oar-coordinator-mcp-validation.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer } from './helpers.js';

function makeStubRuntime(): CoordinatorDispatchRuntime {
  return {
    dispatchDeps: {} as CoordinatorDispatchRuntime['dispatchDeps'],
    machineNameOf: () => null,
    dispatchOncePerTurn: (_args, run) => run(),
    reopenSteeredTodo: () => {},
    addChiefWatchForResumedTodo: () => {},
  };
}

function makeMcpDeps(server: ReturnType<typeof bootServer>): CoordinatorMcpDeps {
  return {
    db: server.db,
    store: new OarStreamStore({ db: server.db, streamsDir: server.ctx.attachmentsDir }),
    machineHub: server.machineHub,
    secretBox: server.ctx.secretBox,
    teamId: server.team.id,
    sessionId: 'session-role-check',
    attachmentsDir: server.ctx.attachmentsDir,
    threadId: 'thread-role-check',
    turnId: () => 'turn-role-check',
  };
}

describe('RoleProfile coordinator capability enforcement (#8542)', () => {
  test('buildCoordinatorCommunicationTools and createReplyToOwnerTool enforce RoleProfile ask_owner and supportsHostTools across all roles', () => {
    const server = bootServer({ authToken: 'role-profile-coord-comm' });
    const mcpDeps = makeMcpDeps(server);
    const commDeps: CommunicationToolDeps = {
      resolveTurn: () => ({ turnId: 'turn-role-check', threadId: 'thread-role-check' }),
      record: (input) => input,
    };

    const byRole = Object.fromEntries(
      DUNE_ROLES.map((role) => [
        role,
        buildCoordinatorCommunicationTools(mcpDeps, role).map((t) => t.name),
      ]),
    ) as Record<AgentRole, string[]>;

    expect(byRole.coordinator).toEqual(['reply_to_owner', 'no_action_needed']);
    expect(byRole.worker).toEqual(['reply_to_owner', 'no_action_needed']);
    expect(byRole.side_chat).toEqual(['no_action_needed']);
    expect(byRole.oneshot).toEqual([]);

    for (const role of ['side_chat', 'oneshot'] as const) {
      const tool = createReplyToOwnerTool(commDeps, { role });
      expect(() => tool.invoke({ text: 'hello' })).toThrow(/not permitted capability "ask_owner"/);
    }

    const coordTool = createReplyToOwnerTool(commDeps, { role: 'coordinator' });
    expect(coordTool.invoke({ text: 'ready' })).toMatchObject({ kind: 'reply', text: 'ready' });
  });

  test('dispatch, task-control, and ask_user handlers fail closed on unauthorized roles before touching state', async () => {
    const server = bootServer({ authToken: 'role-profile-coord-handlers' });
    const mcpDeps = makeMcpDeps(server);
    const runtime = makeStubRuntime();

    for (const role of DUNE_ROLES) {
      if (!roleHasCapability(role, 'dispatch_tasks')) {
        await expect(handleDispatchTask(mcpDeps, runtime, {}, role)).rejects.toThrow(
          /not permitted capability "dispatch_tasks"/,
        );
      }
      if (!roleHasCapability(role, 'mutate_durable_state')) {
        await expect(handleSteerTask(mcpDeps, runtime, {}, role)).rejects.toThrow(
          /not permitted capability "mutate_durable_state"/,
        );
        await expect(handleShipTask(mcpDeps, runtime, {}, role)).rejects.toThrow(
          /not permitted capability "mutate_durable_state"/,
        );
        await expect(handleStopTask(mcpDeps, runtime, {}, role)).rejects.toThrow(
          /not permitted capability "mutate_durable_state"/,
        );
        await expect(handleCompleteTask(mcpDeps, runtime, {}, role)).rejects.toThrow(
          /not permitted capability "mutate_durable_state"/,
        );
      }
      if (!roleHasCapability(role, 'ask_owner')) {
        await expect(handleAskUser(mcpDeps, runtime, {}, role)).rejects.toThrow(
          /not permitted capability "ask_owner"/,
        );
      }
    }
  });
});
