import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { COORDINATOR_PROTOCOL_PROMPT } from '../src/prompts/coordinator.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { assertCoordinatorStablePrefix } from '../src/services/coordinator/prompt-split.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer } from './helpers.js';

describe('Coordinator dispatch/briefing & steer boundary', () => {
  test('dispatch_task and message_task schemas enforce fresh-worker default, factual briefing, and steer scope', () => {
    const s = bootServer();
    try {
      const store =
        s.ctx.oarStreamStore ??
        new OarStreamStore({ db: s.ctx.db, streamsDir: join(s.ctx.dataDir, 'streams') });
      const tools = buildCoordinatorMcpTools({
        db: s.ctx.db,
        teamId: s.team.id,
        threadId: 'chief-boundary-test',
        sessionId: 'coord-boundary-test',
        projectId: null,
        hub: s.ctx.hub,
        secretBox: s.ctx.secretBox,
        store,
        attachmentsDir: s.ctx.attachmentsDir,
        machineHub: s.ctx.machineHub,
        dataDir: s.ctx.dataDir,
      });

      const dispatchTool = tools.find((tool) => tool.name === 'dispatch_task');
      const steerTool = tools.find((tool) => tool.name === 'message_task');
      expect(dispatchTool).toBeDefined();
      expect(steerTool).toBeDefined();

      expect(dispatchTool?.description).toContain('fresh isolated Worker');
      expect(dispatchTool?.description).toContain(
        'only for genuinely independent new deliverables',
      );
      expect(dispatchTool?.description).toContain('dispatch_task with sourceTaskId');
      expect(dispatchTool?.description).not.toContain(
        'default for every new or post-completion deliverable',
      );

      const props = (
        dispatchTool?.inputSchema as {
          properties?: Record<string, { description?: string }>;
        }
      )?.properties;
      const briefingDesc = props?.briefing?.description ?? '';
      expect(briefingDesc).toContain('known target file paths or confirmed coordinates');
      expect(briefingDesc).toContain('skip blind repo search');
      expect(briefingDesc).toContain('1–3 short lines max');
      expect(briefingDesc).toContain('never pre-diagnose code');
      expect(briefingDesc).toContain('never write a step-by-step plan');
      expect(briefingDesc).toContain('never repeat generic coding rules');

      expect(steerTool?.description).toContain('in-flight OAR Worker');
      expect(steerTool?.description).toContain('mid-run adjustments or added constraints');
      expect(steerTool?.description).toContain('pre-landing verification rework');
      expect(steerTool?.description).toContain('continue a task the owner explicitly named');
      expect(steerTool?.description).toContain('followup_resume');
      expect(steerTool?.description).toContain('Never send unrelated work into an in-flight task');
      expect(steerTool?.description).not.toContain(
        'Open separate or post-landing deliverables via `dispatch_task` instead.',
      );

      const listTool = tools.find((tool) => tool.name === 'list_tasks');
      const listProps = (listTool?.inputSchema as { properties?: Record<string, unknown> })
        ?.properties;
      expect(listProps).toBeDefined();
      expect(Object.keys(listProps ?? {})).toContain('includeArchived');
    } finally {
      s.dispose();
    }
  });

  test('COORDINATOR_PROTOCOL_PROMPT carries briefing paths and steer-vs-dispatch boundary', () => {
    expect(() => assertCoordinatorStablePrefix(COORDINATOR_PROTOCOL_PROMPT)).not.toThrow();
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('`briefing`');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('file paths');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('`message_task`');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('in-flight edits');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('unarchived');
    expect(COORDINATOR_PROTOCOL_PROMPT).not.toContain('new goals -> `dispatch_task`');
  });
});
