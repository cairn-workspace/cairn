import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { project } from '../src/db/schema.js';
import { buildChiefSystemPrompt } from '../src/services/chief/prompts.js';
import { buildCoordinatorMcpTools } from '../src/services/oar-coordinator-mcp.js';
import {
  COORDINATOR_PROTOCOL_PROMPT,
  defaultAppendSystemPromptLoader,
} from '../src/services/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/services/oar-stream-store.js';
import * as taskShip from '../src/services/task-ship.js';
import { bootServer, req } from './helpers.js';

describe('s176-merge-is-a-prompt', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupServer() {
    const tmp = mkdtempSync(join(tmpdir(), 's176-prompt-'));
    dirs.push(tmp);
    const s = bootServer({ dataDir: tmp });
    s.ctx.db
      .insert(project)
      .values({
        id: 'proj-cairn',
        teamId: s.ctx.team.id,
        name: 'cairn',
        repoKind: 'github',
        githubRepo: 'xiechimon/cairn',
        baseBranch: 'main',
        shipInstruction:
          'Run node scripts/ops/ship-cairn-task.mjs and verify green gate before landing.',
      })
      .run();
    s.ctx.db
      .insert(project)
      .values({
        id: 'proj-local',
        teamId: s.ctx.team.id,
        name: 'local-app',
        repoKind: 'local',
        localPath: '/tmp/local-app',
        baseBranch: '',
      })
      .run();
    s.ctx.db
      .insert(project)
      .values({
        id: 'proj-archived',
        teamId: s.ctx.team.id,
        name: 'archived-repo',
        repoKind: 'github',
        githubRepo: 'xiechimon/old',
        archivedAt: Date.now(),
      })
      .run();
    s.ctx.db
      .insert(project)
      .values({
        id: 'proj-notes',
        teamId: s.ctx.team.id,
        name: 'notes-no-repo',
      })
      .run();
    return s;
  }

  it('removes autoShip regex classifier, flag helpers, and POST /auto-ship endpoint', async () => {
    const legacyClassifier = ['userMessage', 'RequestsAutoShip'].join('');
    expect(legacyClassifier in taskShip).toBe(false);
    expect('setOarSessionAutoShip' in taskShip).toBe(false);
    expect('triggerAutoShipOnTaskDone' in taskShip).toBe(false);

    const s = setupServer();
    const res = await req(s.app, 'POST', '/api/oar/sessions/sess-1/auto-ship', { enabled: true });
    expect(res.status).toBe(404);
  });

  it('removes autoShip parameter from Coordinator MCP dispatch_task tool', () => {
    const s = setupServer();
    const store =
      s.ctx.oarStreamStore ??
      new OarStreamStore({ db: s.ctx.db, streamsDir: join(s.ctx.dataDir, 'streams') });
    const tools = buildCoordinatorMcpTools({
      db: s.ctx.db,
      teamId: s.ctx.team.id,
      threadId: 'chief-1',
      sessionId: 'coord-sess-1',
      projectId: 'proj-cairn',
      hub: s.ctx.hub,
      secretBox: s.ctx.secretBox,
      store,
      attachmentsDir: s.ctx.attachmentsDir,
      machineHub: s.ctx.machineHub,
      dataDir: s.ctx.dataDir,
    });
    const dispatchTool = tools.find((t) => t.name === 'dispatch_task');
    expect(dispatchTool).toBeDefined();
    const props =
      (dispatchTool?.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {};
    expect('autoShip' in props).toBe(false);
  });

  it('teaches Coordinator system prompt each repo project ship instruction and both prompt-based merge rules', () => {
    const s = setupServer();
    expect(COORDINATOR_PROTOCOL_PROMPT.length).toBeLessThan(800);

    const loader = defaultAppendSystemPromptLoader(s.ctx.db);
    const appendPrompt = loader({
      teamId: s.ctx.team.id,
      threadId: 'chief-1',
      projectId: null,
    });
    expect(typeof appendPrompt).toBe('string');
    expect(appendPrompt).toContain('ship_task');
    expect(appendPrompt).toContain('### Project: cairn');
    expect(appendPrompt).toContain('ship-cairn-task.mjs');
    expect(appendPrompt).toContain('### Project: local-app (id: proj-local, base: main)');
    expect(appendPrompt).toContain('完成后按本项目的合并说明合并');
    expect(appendPrompt).toContain(
      'NEVER call `ship_task` or send/append any merge/ship instruction unless the user explicitly asked',
    );
    expect(appendPrompt).not.toContain('notes-no-repo');
    expect(appendPrompt).not.toContain('archived-repo');

    const scoped = taskShip.buildCoordinatorShipPromptSection(
      s.ctx.db,
      s.ctx.team.id,
      'proj-local',
    );
    expect(scoped).toContain('local-app');
    expect(scoped).not.toContain('### Project: cairn');

    const empty = taskShip.buildCoordinatorShipPromptSection(s.ctx.db, s.ctx.team.id, 'proj-notes');
    expect(empty).toBe('');

    const chiefPrompt = buildChiefSystemPrompt(s.ctx, s.ctx.team.id);
    expect(chiefPrompt.text).toContain('### Project: cairn');
    expect(chiefPrompt.text).toContain('ship-cairn-task.mjs');
    expect(chiefPrompt.text).toContain('完成后按本项目的合并说明合并');
  });
});
