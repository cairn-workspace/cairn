import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { createDb } from '../src/db/client.js';
import {
  chiefThread,
  chiefTurnUsage,
  mcpConnector,
  project,
  provider,
  team,
} from '../src/db/schema.js';
import { defaultAppendSystemPromptLoader } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import {
  classifyTtftBucket,
  computePercentile,
  createTtftMetricsTracker,
  summarizeChiefTurnUsageTtft,
  summarizeTtftSamples,
} from '../src/services/coordinator/ttft-metrics.js';
import {
  clearConnectorToolDefsCache,
  connectorToolDefsForTeam,
} from '../src/services/integrations/connector-broker.js';
import { scanLocalSkills } from '../src/services/integrations/skills.js';
import { memoryScopeRoot } from '../src/services/memory/memory-files.js';
import {
  clearSessionMemoryPrefix,
  freezeSessionMemoryPrefix,
  resolveSessionMemoryPrompt,
} from '../src/services/memory/memory-prefix-cache.js';
import {
  clearCoordinatorPiAgentDirCache,
  syncCoordinatorPiAgentDir,
} from '../src/services/oar/oar-pi-agent-dir.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearCoordinatorPiAgentDirCache();
  clearConnectorToolDefsCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('coordinator TTFT caches and P50/P95 metrics (#5988)', () => {
  test('connectorToolDefsForTeam sorts deterministically, reuses cache, and invalidates on DB update', () => {
    const db = createDb(':memory:');
    const now = Date.now();
    db.insert(team).values({ id: 't1', name: 'Team 1', createdAt: now }).run();
    db.insert(mcpConnector)
      .values({
        id: 'c1',
        teamId: 't1',
        slug: 'zeta',
        label: 'Zeta',
        transport: 'http',
        url: 'https://zeta.example/mcp',
        status: 'connected',
        headerNames: [],
        toolsJson: [
          {
            name: 'z_read',
            description: 'Read Z',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
          },
          {
            name: 'a_read',
            description: 'Read A',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
          },
        ],
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const first = connectorToolDefsForTeam(db, 't1', { readOnlyOnly: true });
    expect(first.map((d) => d.name)).toEqual(['connector_zeta__z_read', 'connector_zeta__a_read']);

    const second = connectorToolDefsForTeam(db, 't1', { readOnlyOnly: true });
    expect(second).toEqual(first);
    expect(second).not.toBe(first);

    db.update(mcpConnector)
      .set({
        toolsJson: [
          {
            name: 'm_read',
            description: 'Read M',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
          },
        ],
        updatedAt: now + 1000,
      })
      .where(eq(mcpConnector.id, 'c1'))
      .run();

    const third = connectorToolDefsForTeam(db, 't1', { readOnlyOnly: true });
    expect(third.map((d) => d.name)).toEqual(['connector_zeta__m_read']);
  });

  test('syncCoordinatorPiAgentDir skips redundant disk writes on cache hit and invalidates on change or deletion', () => {
    const db = createDb(':memory:');
    const dataDir = makeTempDir('cairn-pi-cache-');
    const now = Date.now();
    db.insert(team).values({ id: 't1', name: 'Team 1', createdAt: now }).run();
    db.insert(provider)
      .values({
        id: 'prov-1',
        teamId: 't1',
        providerId: 'openai',
        label: 'OpenAI',
        createdBy: 'u-1',
        baseUrl: 'https://api.openai.com/v1',
        api: 'openai-responses',
        authHeader: true,
        compat: {},
        models: [{ id: 'gpt-5', name: 'GPT-5' }],
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const allowed = new Set(['openai']);
    const env1 = syncCoordinatorPiAgentDir({
      db,
      dataDir,
      teamId: 't1',
      allowedProviderIds: allowed,
      includeServerAccounts: false,
    });
    const piDir = env1.PI_CODING_AGENT_DIR;
    if (piDir === undefined) throw new Error('expected PI_CODING_AGENT_DIR');
    const modelsPath = join(piDir, 'models.json');
    const stat1 = statSync(modelsPath);

    const env2 = syncCoordinatorPiAgentDir({
      db,
      dataDir,
      teamId: 't1',
      allowedProviderIds: allowed,
      includeServerAccounts: false,
    });
    expect(env2).toEqual(env1);
    const stat2 = statSync(modelsPath);
    expect(stat2.ino).toBe(stat1.ino);
    expect(stat2.mtimeMs).toBe(stat1.mtimeMs);

    unlinkSync(modelsPath);
    syncCoordinatorPiAgentDir({
      db,
      dataDir,
      teamId: 't1',
      allowedProviderIds: allowed,
      includeServerAccounts: false,
    });
    expect(statSync(modelsPath).size).toBeGreaterThan(0);

    db.update(provider)
      .set({
        models: [
          { id: 'gpt-5', name: 'GPT-5' },
          { id: 'gpt-5-mini', name: 'GPT-5 Mini' },
        ],
        updatedAt: now + 5000,
      })
      .where(eq(provider.providerId, 'openai'))
      .run();

    const env3 = syncCoordinatorPiAgentDir({
      db,
      dataDir,
      teamId: 't1',
      allowedProviderIds: allowed,
      includeServerAccounts: false,
    });
    expect(env3.PI_CODING_AGENT_DIR).toBe(env1.PI_CODING_AGENT_DIR);
  });

  test('defaultAppendSystemPromptLoader caches across unchanged calls, invalidates on MEMORY.md/skill/project changes, and preserves frozen memory prefix', async () => {
    const db = createDb(':memory:');
    const dataDir = makeTempDir('cairn-prompt-data-');
    const skillsDir = makeTempDir('cairn-prompt-skills-');
    const now = Date.now();
    db.insert(team).values({ id: 't1', name: 'Team 1', createdAt: now }).run();
    db.insert(project)
      .values({
        id: 'p1',
        teamId: 't1',
        name: 'Proj 1',
        instructions: 'Initial project rule',
      })
      .run();

    const teamMemDir = memoryScopeRoot(dataDir, { teamId: 't1', projectId: null });
    mkdirSync(teamMemDir, { recursive: true });
    const teamMemFile = join(teamMemDir, 'MEMORY.md');
    writeFileSync(teamMemFile, 'Team memory v1\n', 'utf8');

    const skillOneDir = join(skillsDir, 'alpha-skill');
    mkdirSync(skillOneDir, { recursive: true });
    writeFileSync(
      join(skillOneDir, 'SKILL.md'),
      '---\nname: alpha-skill\ndescription: Alpha helper\n---\nBody\n',
      'utf8',
    );
    const past = new Date(Date.now() - 5000);
    utimesSync(skillsDir, past, past);
    utimesSync(skillOneDir, past, past);
    utimesSync(join(skillOneDir, 'SKILL.md'), past, past);

    expect(scanLocalSkills(skillsDir).map((s) => s.id)).toEqual(['alpha-skill']);
    expect(scanLocalSkills(skillsDir).map((s) => s.id)).toEqual(['alpha-skill']);

    const loader = defaultAppendSystemPromptLoader(db, dataDir, skillsDir);
    const p1 = await loader({ teamId: 't1', threadId: 'th1', projectId: 'p1' });
    const p2 = await loader({ teamId: 't1', threadId: 'th1', projectId: 'p1' });
    expect(p1).toBe(p2);
    expect(p1).toContain('Team memory v1');
    expect(p1).toContain('alpha-skill');
    expect(p1).toContain('Initial project rule');

    writeFileSync(teamMemFile, 'Team memory v2 updated content\n', 'utf8');
    const future = new Date(Date.now() + 2000);
    utimesSync(teamMemFile, future, future);
    const p3 = await loader({ teamId: 't1', threadId: 'th1', projectId: 'p1' });
    expect(p3).toContain('Team memory v2 updated content');
    expect(p3).not.toBe(p1);

    db.update(project)
      .set({ instructions: 'Updated project rule v2' })
      .where(eq(project.id, 'p1'))
      .run();
    const p4 = await loader({ teamId: 't1', threadId: 'th1', projectId: 'p1' });
    expect(p4).toContain('Updated project rule v2');

    const sessionKey = 'session-prefix-stability';
    const scope = {};
    const frozen = freezeSessionMemoryPrefix(
      sessionKey,
      [{ title: 'Team Memory (MEMORY.md)', content: 'Team memory v1' }],
      now,
      scope,
    );
    const resolved = resolveSessionMemoryPrompt(
      sessionKey,
      [{ title: 'Team Memory (MEMORY.md)', content: 'Team memory v2 updated content' }],
      now + 1000,
      scope,
    );
    expect(resolved.frozen).toBe(true);
    expect(resolved.prefixEntries).toEqual(frozen.entries);
    expect(resolved.tailEntries).toEqual([
      { title: 'Team Memory (MEMORY.md)', content: 'Team memory v2 updated content' },
    ]);
    clearSessionMemoryPrefix(sessionKey, scope);
  });

  test('computes hot/cold/compacting TTFT P50 and P95 metrics from samples and chiefTurnUsage rows', () => {
    expect(computePercentile([], 50)).toBeNull();
    expect(computePercentile([250], 95)).toBe(250);
    expect(computePercentile([100, 200, 300, 400, 500], 50)).toBe(300);
    expect(computePercentile([100, 200, 300, 400, 500], 95)).toBe(500);

    expect(classifyTtftBucket({ coldOpen: true, compacting: false })).toBe('cold');
    expect(classifyTtftBucket({ coldOpen: false, compacting: true })).toBe('compacting');
    expect(classifyTtftBucket({ coldOpen: true, compacting: true })).toBe('compacting');
    expect(classifyTtftBucket({ coldOpen: false, compacting: false })).toBe('hot');

    const summary = summarizeTtftSamples([
      { bucket: 'hot', ttftMs: 120 },
      { bucket: 'hot', ttftMs: 180 },
      { bucket: 'hot', ttftMs: 240 },
      { bucket: 'hot', ttftMs: 300 },
      { bucket: 'cold', ttftMs: 900 },
      { bucket: 'cold', ttftMs: 1500 },
      { bucket: 'compacting', ttftMs: 2200 },
    ]);
    expect(summary.hot).toEqual({ count: 4, p50Ms: 180, p95Ms: 300, minMs: 120, maxMs: 300 });
    expect(summary.cold).toEqual({ count: 2, p50Ms: 900, p95Ms: 1500, minMs: 900, maxMs: 1500 });
    expect(summary.compacting).toEqual({
      count: 1,
      p50Ms: 2200,
      p95Ms: 2200,
      minMs: 2200,
      maxMs: 2200,
    });
    expect(summary.overall.count).toBe(7);

    const tracker = createTtftMetricsTracker({ maxSamplesPerBucket: 3 });
    tracker.record({ bucket: 'hot', ttftMs: 1000 });
    tracker.record({ bucket: 'hot', ttftMs: 100 });
    tracker.record({ bucket: 'hot', ttftMs: 200 });
    tracker.record({ bucket: 'hot', ttftMs: 300 });
    expect(tracker.snapshot().hot).toEqual({
      count: 3,
      p50Ms: 200,
      p95Ms: 300,
      minMs: 100,
      maxMs: 300,
    });

    const db = createDb(':memory:');
    const now = Date.now();
    db.insert(team).values({ id: 't1', name: 'Team 1', createdAt: now }).run();
    db.insert(chiefThread)
      .values({
        id: 'th1',
        chiefId: 'chief-1',
        userId: 'u-1',
        teamId: 't1',
        title: 'Main',
        sessionId: 'sess-1',
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    db.insert(chiefTurnUsage)
      .values([
        {
          stepId: 's1',
          threadId: 'th1',
          model: 'm1',
          ttftMs: 1100,
          compactAt: null,
          createdAt: now,
          firstReportAt: now,
        },
        {
          stepId: 's2',
          threadId: 'th1',
          model: 'm1',
          ttftMs: 200,
          compactAt: null,
          createdAt: now + 1000,
          firstReportAt: now + 1000,
        },
        {
          stepId: 's3',
          threadId: 'th1',
          model: 'm1',
          ttftMs: 2400,
          compactAt: 100000,
          createdAt: now + 2000,
          firstReportAt: now + 2000,
        },
      ])
      .run();

    const dbSummary = summarizeChiefTurnUsageTtft(db, {
      threadId: 'th1',
      coldStepIds: new Set(['s1']),
    });
    expect(dbSummary.cold.p50Ms).toBe(1100);
    expect(dbSummary.hot.p50Ms).toBe(200);
    expect(dbSummary.compacting.p50Ms).toBe(2400);
    expect(dbSummary.overall.count).toBe(3);
  });
});
