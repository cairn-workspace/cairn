import { describe, expect, it, onTestFinished } from 'vitest';
import {
  COORDINATOR_PROTOCOL_PROMPT,
  DEFAULT_COORDINATOR_REANCHOR_NOTE,
} from '../src/prompts/coordinator.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { bootServer } from './helpers.js';

describe('Coordinator routing rule single-source invariants', () => {
  it('states an unambiguous unarchived four-state rule without legacy contradictions', () => {
    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).not.toContain('has session');
    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).toContain('unarchived');
    // Two-tier tool loading invariant: reanchor note never hardcodes on-demand tool names.
    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).not.toContain('list_tasks');
    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).not.toContain('search_history');

    expect(COORDINATOR_PROTOCOL_PROMPT).not.toContain('new goals -> `dispatch_task`');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('unarchived');
  });

  it('keeps routing in dispatch_task (with compact descriptions) and not repeated in message_task', () => {
    const s = bootServer();
    onTestFinished(() => s.dispose());
    const tools = buildCoordinatorMcpTools({
      db: s.db,
      store: oarStreamStoreOf(s.ctx),
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      hub: s.hub,
      user: s.user,
      teamId: s.team.id,
      sessionId: 'coord-session-prompt-invariant',
      attachmentsDir: s.attachmentsDir,
    });
    const byName = new Map(tools.map((t) => [t.name, t]));
    const steer = byName.get('message_task')!;
    const dispatch = byName.get('dispatch_task')!;
    const listTasks = byName.get('list_tasks')!;

    expect(steer.description ?? '').not.toContain('bare dispatch_task');
    expect((steer.description ?? '').length).toBeLessThanOrEqual(600);
    expect((dispatch.description ?? '').length).toBeLessThanOrEqual(860);

    const props = listTasks.inputSchema.properties as Record<string, { description?: string }>;
    // 24h cutoff behavior is stated once in list_tasks — not repeated in the query parameter description.
    expect(props.query?.description ?? '').not.toContain('24');
  });
});
