import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chiefTurnUsage, machine, routingRule, teamTopModels } from '../../src/db/schema.js';
import { createCoordinatorAutoDreamResolver } from '../../src/services/coordinator/autodream-model-runner.js';
import {
  isCoordinatorAccountExhausted,
  runCoordinatorOneShot,
} from '../../src/services/coordinator/coordinator-oneshot.js';
import { buildCoordinatorMcpTools } from '../../src/services/coordinator/oar-coordinator-mcp.js';
import { coordinatorHandoffSummarizer } from '../../src/services/oar/oar-session-handoff.js';
import {
  formatTopModelsPromptSection,
  listLiveModelCatalog,
  readTopModels,
  updateTopModelRoleNote,
  writeTopModels,
} from '../../src/services/providers/top-models.js';
import { bootServer } from '../helpers.js';

const disposers: Array<() => void> = [];
afterEach(() => {
  while (disposers.length > 0) disposers.pop()?.();
});

async function makeTeam() {
  const booted = await bootServer();
  disposers.push(() => booted.dispose());
  return { ...booted, teamId: booted.ctx.team.id };
}

describe('#8020: retire lightweight-model & agent-maintained favorite roleNote', () => {
  it('deletes apps/server/src/services/providers/lightweight-model.ts', () => {
    const legacyPath = resolve(
      import.meta.dirname,
      '../../src/services/providers/lightweight-model.ts',
    );
    expect(existsSync(legacyPath)).toBe(false);
  });

  it('runs AutoDream and OAR handoff summary on an OAR subscription coordinator with no HTTP API key and logs chief_turn_usage by purpose', async () => {
    const { ctx, teamId } = await makeTeam();
    ctx.db.delete(routingRule).run();
    ctx.db
      .insert(routingRule)
      .values({
        id: 'rule-coord-ag',
        teamId,
        use: 'coordinator',
        provider: 'antigravity',
        modelId: 'gemini-3-pro',
        thinkingLevel: 'low',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      } as never)
      .run();
    const calls: string[] = [];
    const oarOneShot = vi.fn(async (req) => {
      calls.push(req.purpose);
      if (req.purpose === 'autodream') {
        return {
          text: JSON.stringify({
            updates: [{ relPath: 'MEMORY.md', content: '# Consolidated\n- ok\n' }],
          }),
          usage: { input: 120, output: 45, cacheRead: 10, cacheWrite: 0 },
        };
      }
      return {
        text: 'Handoff summary via OAR coordinator default model.',
        usage: { input: 90, output: 30, cacheRead: 0, cacheWrite: 0 },
      };
    });
    const resolved = createCoordinatorAutoDreamResolver({
      db: ctx.db,
      box: ctx.secretBox,
      oarOneShot,
    })({
      teamId,
    });
    expect(resolved?.model?.model).toBe('antigravity/gemini-3-pro');
    if (!resolved?.consolidationRunner) throw new Error('expected resolved runner');
    const out = await resolved.consolidationRunner({
      scope: { teamId },
      now: Date.now(),
      orientation: {} as never,
      referenceDateIso: '2026-12-28',
      maxIndexLines: 100,
      maxIndexBytes: 8000,
      maxTopicBytes: 8000,
      signal: {
        newSessionCount: 1,
        recentSessionIds: ['s1'],
        relativeDateHits: [],
        deadFileRefs: [],
        oversizedTopics: [],
      },
      files: [{ relPath: 'MEMORY.md', sha256: 'deadbeef', protectedLines: [], content: '# Old\n' }],
    });
    expect(out.updates[0]?.relPath).toBe('MEMORY.md');

    const handoff = coordinatorHandoffSummarizer({ db: ctx.db, box: ctx.secretBox, oarOneShot });
    const summary = await handoff({
      teamId,
      projectId: null,
      goal: 'Ship #8020',
      tail: 'Recent tail',
      diffStat: '1 file changed',
      rateLimitLine: '429 rate_limit_exceeded',
    });
    expect(summary).toContain('Handoff summary via OAR coordinator default model.');
    expect(calls).toEqual(['autodream', 'oar-handoff']);
    const usageRows = ctx.db.select().from(chiefTurnUsage).all();
    expect(
      usageRows.some(
        (r) => r.stepId.includes('autodream') && r.input === 110 && r.cacheRead === 10,
      ),
    ).toBe(true);
    expect(usageRows.some((r) => r.stepId.includes('oar-handoff') && r.input === 90)).toBe(true);
  });

  it('skips one-shot execution when Coordinator default account is quota-exhausted', async () => {
    const { ctx, teamId } = await makeTeam();
    const now = Date.now();
    ctx.db.delete(routingRule).run();
    ctx.db
      .insert(routingRule)
      .values({
        id: 'rule-coord-claude',
        teamId,
        use: 'coordinator',
        provider: 'claude-code',
        modelId: 'claude-sonnet-4-6',
        thinkingLevel: null,
        createdAt: now,
        updatedAt: now,
      } as never)
      .run();
    ctx.db
      .insert(machine)
      .values({
        id: 'mach-local',
        teamId,
        name: 'local-host',
        kind: 'local' as const,
        tokenHash: 'hash-local',
        online: true,
        acceptsAutoDispatch: true,
        capabilities: {
          mcpServers: [],
          skills: [],
          accounts: {
            claude: {
              activeAccountId: 'acct-1',
              accounts: [
                {
                  id: 'acct-1',
                  label: 'Primary',
                  state: 'limited',
                  paused: false,
                  limitedUntil: now + 3600_000,
                },
              ],
            },
          },
        } as never,
        createdAt: now,
        updatedAt: now,
      } as never)
      .run();
    expect(isCoordinatorAccountExhausted(ctx.db, teamId, 'claude', 'claude-sonnet-4-6', now)).toBe(
      true,
    );
    const oarOneShot = vi.fn();
    const res = await runCoordinatorOneShot(
      { db: ctx.db, box: ctx.secretBox, oarOneShot, now: () => now },
      { teamId, purpose: 'autodream', prompt: 'consolidate' },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('quota_exhausted');
    expect(oarOneShot).not.toHaveBeenCalled();
  });

  it('enforces auto vs manual roleNote lock, update_top_model_note boundary, and retires tags on write/prompt', async () => {
    const { ctx, teamId } = await makeTeam();
    ctx.db
      .insert(teamTopModels)
      .values({
        teamId,
        models: JSON.stringify([
          {
            provider: 'claude-code',
            modelId: 'gpt-5',
            thinkingLevel: 'medium',
            roleNote: 'Legacy note',
            tags: ['coding'],
          },
        ]),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      } as never)
      .run();
    const readLegacy = readTopModels(ctx.db, teamId);
    expect(readLegacy.models?.[0]?.roleNote).toBe('Legacy note');
    expect(readLegacy.models?.[0]?.tags).toBeUndefined();

    writeTopModels(ctx.db, teamId, [
      {
        provider: 'claude-code',
        modelId: 'gpt-5',
        thinkingLevel: 'medium',
        roleNote: 'Owner manual note',
      },
      { provider: 'antigravity', modelId: 'claude-sonnet-4-6', thinkingLevel: null },
    ]);
    const rawStored = ctx.db
      .select()
      .from(teamTopModels)
      .where(eq(teamTopModels.teamId, teamId))
      .get();
    expect(rawStored?.models).not.toContain('"tags"');
    expect(readTopModels(ctx.db, teamId).models?.[0]?.roleNoteSource).toBe('manual');

    const blocked = updateTopModelRoleNote(ctx.db, teamId, {
      provider: 'claude-code',
      modelId: 'gpt-5',
      roleNote: 'Auto overwrite attempt',
      source: 'auto',
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.reason).toBe('manual_locked');

    const autoUpdated = updateTopModelRoleNote(ctx.db, teamId, {
      provider: 'antigravity',
      modelId: 'claude-sonnet-4-6',
      roleNote: 'Strong general coding and synthesis',
      source: 'auto',
    });
    expect(autoUpdated.ok).toBe(true);
    expect(readTopModels(ctx.db, teamId).models?.[1]).toMatchObject({
      roleNote: 'Strong general coding and synthesis',
      roleNoteSource: 'auto',
    });

    const tools = buildCoordinatorMcpTools({ db: ctx.db, teamId, threadId: 'thread-1' } as never);
    const noteTool = tools.find((t) => t.name === 'update_top_model_note');
    if (!noteTool) throw new Error('expected update_top_model_note tool');
    const missingResult = await noteTool.invoke({
      model: 'google/gemini-2.5-pro',
      roleNote: 'No add',
    });
    expect(JSON.stringify(missingResult)).toContain('not_found');
    expect(readTopModels(ctx.db, teamId).models?.map((m) => `${m.provider}/${m.modelId}`)).toEqual([
      'claude-code/gpt-5',
      'antigravity/claude-sonnet-4-6',
    ]);
    const promptSection = formatTopModelsPromptSection(ctx.db, teamId, {
      includeRoleMetadata: true,
    });
    expect(promptSection).toContain('Owner manual note');
    expect(promptSection).not.toContain('[');
    for (const m of listLiveModelCatalog(ctx.db, teamId).topModels) {
      expect('tags' in m).toBe(false);
    }
  });
});
