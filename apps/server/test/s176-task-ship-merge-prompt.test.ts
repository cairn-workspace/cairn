import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { project } from '../src/db/schema.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { defaultAppendSystemPromptLoader } from '../src/services/coordinator/oar-coordinator-supervisor/prompts.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import * as taskShip from '../src/services/tasks/task-ship.js';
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
          'Run node scripts/ops/landing/ship-cairn-task.mjs and verify green gate before landing.',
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

    const loader = defaultAppendSystemPromptLoader(s.ctx.db);
    const appendPrompt = loader({
      teamId: s.ctx.team.id,
      threadId: 'chief-1',
      projectId: null,
    });
    expect(typeof appendPrompt).toBe('string');
    expect(appendPrompt).toContain('ship_task');
    expect(appendPrompt).toContain('- cairn (');
    expect(appendPrompt).not.toContain('ship-cairn-task.mjs');
    expect(appendPrompt).toContain('- local-app (id: proj-local, base: main');
    expect(appendPrompt).toContain('mergeRequestQuote');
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
    expect(scoped).not.toContain('- cairn (');

    const empty = taskShip.buildCoordinatorShipPromptSection(s.ctx.db, s.ctx.team.id, 'proj-notes');
    expect(empty).toBe('');
  });

  it('the default GitHub ship checks Merge Queue/branch protection before direct push, rebases on race, and falls back to PR on protection', () => {
    const steps = taskShip
      .buildDefaultShipPrompt({
        repoKind: 'github',
        taskBranch: 'cairn/task-1',
        baseBranch: 'main',
      })
      .split('\n');
    const mergeQueueStep = steps.find(
      (step) => /Merge Queue/i.test(step) && /before attempting/i.test(step),
    );
    expect(mergeQueueStep).toMatch(/do NOT push directly to `main`/);
    expect(mergeQueueStep).toMatch(/gh pr merge --auto/);
    const raced = steps.find((step) => /non-fast-forward/.test(step) && /fetch first/.test(step));
    expect(raced).toMatch(/go back to step 2/);
    expect(raced).toMatch(/push again/);
    const fallbackPr = steps.find(
      (step) => /protected branch/.test(step) && /never because `main` moved/.test(step),
    );
    expect(fallbackPr).toMatch(/pull request/);
    expect(steps.indexOf(mergeQueueStep ?? '')).toBeLessThan(steps.indexOf(raced ?? ''));
    expect(steps.indexOf(raced ?? '')).toBeLessThan(steps.indexOf(fallbackPr ?? ''));
  });

  it.each(['github', 'local'] as const)(
    'the default %s ship tells the worker to commit with a descriptive subject and the configured identity',
    (repoKind) => {
      const commitStep = taskShip
        .buildDefaultShipPrompt({ repoKind, taskBranch: 'cairn/task-1', baseBranch: 'main' })
        .split('\n')
        .find((step) => step.startsWith('1. Commit'));
      expect(commitStep).toMatch(/subject must say what the change does/);
      expect(commitStep).toMatch(/\[Forwarded verbatim from the owner\]/);
      expect(commitStep).toMatch(/identity already configured/);
    },
  );
});
