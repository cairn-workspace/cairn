import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { openDbWithHandle } from '../src/db/client.js';
import { session, team } from '../src/db/schema.js';
import {
  buildAutoDreamConsolidationPrompt,
  createCoordinatorAutoDreamResolver,
  parseAutoDreamRunnerResponse,
} from '../src/services/coordinator/autodream-model-runner.js';
import {
  createAutoDreamBackgroundTick,
  listAutoDreamSnapshots,
  maybeRunAutoDreamForTeamAsync,
  undoAutoDreamSnapshot,
} from '../src/services/memory/memory-autodream.js';
import {
  AUTODREAM_MIN_INTERVAL_MS,
  AUTODREAM_MIN_NEW_SESSIONS,
} from '../src/services/memory/memory-autodream-state.js';
import {
  readMemoryDocument,
  writeMemoryDocumentAtomic,
} from '../src/services/memory/memory-files.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture(teamId = 'team-autodream-runner') {
  const dataDir = mkdtempSync(join(tmpdir(), 'cairn-autodream-runner-'));
  const opened = openDbWithHandle(':memory:');
  const { db } = opened;
  const baseTime = Date.UTC(2026, 11, 10, 12, 0, 0);
  db.insert(team).values({ id: teamId, name: 'AutoDream Runner', createdAt: baseTime }).run();
  cleanups.push(() => {
    opened.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { db, dataDir, teamId, baseTime, deps: { db, dataDir } };
}

function insertSessions(
  f: ReturnType<typeof fixture>,
  count: number,
  startAt: number,
  projectId: string | null = null,
) {
  for (let i = 0; i < count; i += 1) {
    const createdAt = startAt + i * 1_000;
    f.db
      .insert(session)
      .values({
        id: `sess-adr-${projectId ?? 'team'}-${startAt}-${i}`,
        teamId: f.teamId,
        kind: 'worker',
        runtime: 'claude',
        projectId,
        status: 'completed',
        epochCursors: {},
        createdAt,
        updatedAt: createdAt + 500,
        closedAt: createdAt + 500,
      })
      .run();
  }
}

describe('AutoDream coordinator model runner & async team background wiring (#5989)', () => {
  test('parses raw and fenced JSON model responses and rejects malformed payloads', () => {
    const fenced = [
      '```json',
      JSON.stringify({
        updates: [
          {
            relPath: 'MEMORY.md',
            content: '# Memory\n- Deploy target is 2026-12-10\n',
            removedLines: ['- Deploy target is yesterday'],
            normalizedDates: 1,
            conflictsResolved: 0,
            deadRefsPruned: 0,
          },
        ],
      }),
      '```',
    ].join('\n');
    const parsed = parseAutoDreamRunnerResponse(fenced, 'anthropic/claude-sonnet-4');
    expect(parsed.modelUsed).toBe('anthropic/claude-sonnet-4');
    expect(parsed.updates).toHaveLength(1);
    expect(parsed.updates[0]?.relPath).toBe('MEMORY.md');
    expect(parsed.updates[0]?.normalizedDates).toBe(1);

    expect(() => parseAutoDreamRunnerResponse('not valid json')).toThrow();
    expect(() => parseAutoDreamRunnerResponse('{"updates":"bad"}')).toThrow();
  });

  test('maybeRunAutoDreamForTeamAsync runs 4-phase semantic consolidation with chief model and records undoable snapshots', async () => {
    const f = fixture();
    const scope = { teamId: f.teamId, projectId: null };
    writeMemoryDocumentAtomic(f.deps, {
      scope,
      relPath: 'MEMORY.md',
      content:
        '# Team Memory\n- Owner invariant: never bypass merge queue\n- Deploy happened yesterday\n',
      actor: 'owner',
    });
    insertSessions(f, AUTODREAM_MIN_NEW_SESSIONS, f.baseTime);

    const promptsSeen: string[] = [];
    const resolveRunner = createCoordinatorAutoDreamResolver({
      db: f.db,
      resolveProviders: () => ({
        router: { provider: 'anthropic', modelId: 'claude-sonnet-4-5', thinkingLevel: 'low' },
        summary: { provider: 'anthropic', modelId: 'claude-sonnet-4-5', thinkingLevel: null },
      }),
      summarizeFactory: () => async (prompt: string) => {
        promptsSeen.push(prompt);
        return JSON.stringify({
          updates: [
            {
              relPath: 'MEMORY.md',
              content:
                '# Team Memory\n- Owner invariant: never bypass merge queue\n- Deploy happened 2026-12-10\n',
              removedLines: ['- Deploy happened yesterday'],
              normalizedDates: 1,
              conflictsResolved: 0,
              deadRefsPruned: 0,
            },
          ],
        });
      },
    });

    const runAt = f.baseTime + AUTODREAM_MIN_INTERVAL_MS + 60_000;
    const results = await maybeRunAutoDreamForTeamAsync({
      db: f.db,
      dataDir: f.dataDir,
      teamId: f.teamId,
      now: runAt,
      resolveRunner,
    });

    expect(results).toHaveLength(1);
    const first = results[0];
    expect(first?.consolidated).toBe(true);
    expect(first?.mode).toBe('semantic');
    expect(first?.modelUsed).toBe('anthropic/claude-sonnet-4-5');
    expect(first?.fallbackUsed).toBe(false);
    expect(first?.snapshotId).toBeTruthy();
    expect(promptsSeen).toHaveLength(1);
    expect(promptsSeen[0]).toContain('2026-12-11');
    expect(promptsSeen[0]).toContain('Owner invariant: never bypass merge queue');

    const after = readMemoryDocument(f.dataDir, scope, 'MEMORY.md');
    expect(after?.content).toContain('2026-12-10');
    expect(after?.content).toContain('Owner invariant: never bypass merge queue');

    const snapshots = listAutoDreamSnapshots(f.dataDir, scope);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.id).toBe(first?.snapshotId);
    expect(snapshots[0]?.mode).toBe('semantic');

    const undone = undoAutoDreamSnapshot(f.deps, { scope, snapshotId: snapshots[0]!.id });
    expect(undone.restored).toBe(true);
    const restored = readMemoryDocument(f.dataDir, scope, 'MEMORY.md');
    expect(restored?.content).toContain('Deploy happened yesterday');
  });

  test('falls back cleanly to deterministic consolidation when chief model throws', async () => {
    const f = fixture('team-autodream-fallback');
    const scope = { teamId: f.teamId, projectId: null };
    writeMemoryDocumentAtomic(f.deps, {
      scope,
      relPath: 'MEMORY.md',
      content: '# Team Memory\n- Released yesterday\n',
      actor: 'coordinator',
    });
    insertSessions(f, AUTODREAM_MIN_NEW_SESSIONS, f.baseTime);

    const resolveRunner = createCoordinatorAutoDreamResolver({
      db: f.db,
      resolveProviders: () => ({
        router: { provider: 'openai', modelId: 'gpt-5', thinkingLevel: null },
        summary: { provider: 'openai', modelId: 'gpt-5', thinkingLevel: null },
      }),
      summarizeFactory: () => async () => {
        throw new Error('upstream timeout');
      },
    });

    const runAt = f.baseTime + AUTODREAM_MIN_INTERVAL_MS + 60_000;
    const results = await maybeRunAutoDreamForTeamAsync({
      db: f.db,
      dataDir: f.dataDir,
      teamId: f.teamId,
      now: runAt,
      resolveRunner,
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.consolidated).toBe(true);
    expect(results[0]?.mode).toBe('deterministic-fallback');
    expect(results[0]?.fallbackUsed).toBe(true);
    expect(results[0]?.snapshotId).toBeTruthy();
    const after = readMemoryDocument(f.dataDir, scope, 'MEMORY.md');
    expect(after?.content).toContain('2026-12-10');
  });

  test('createAutoDreamBackgroundTick prevents overlapping ticks and reports errors cleanly', async () => {
    let release!: () => void;
    let runs = 0;
    const errors: unknown[] = [];
    const tick = createAutoDreamBackgroundTick(
      async () => {
        runs += 1;
        if (runs === 1) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return;
        }
        throw new Error('boom');
      },
      (err) => {
        errors.push(err);
      },
    );

    const p1 = tick();
    const skipped = await tick();
    expect(skipped).toBe(false);
    expect(runs).toBe(1);
    release();
    expect(await p1).toBe(true);

    expect(await tick()).toBe(true);
    expect(runs).toBe(2);
    expect(errors).toHaveLength(1);
  });

  test('buildAutoDreamConsolidationPrompt includes reference date, budgets, and protected lines', () => {
    const prompt = buildAutoDreamConsolidationPrompt({
      scope: { teamId: 't1', projectId: null },
      now: Date.UTC(2026, 11, 21),
      referenceDateIso: '2026-12-21',
      orientation: {
        scope: { teamId: 't1', projectId: null },
        now: Date.UTC(2026, 11, 21),
        referenceDateIso: '2026-12-21',
        files: [],
      },
      signal: {
        newSessionCount: 5,
        recentSessionIds: ['s1'],
        relativeDateHits: [{ relPath: 'MEMORY.md', line: '- shipped yesterday' }],
        deadFileRefs: [],
        oversizedTopics: [],
      },
      files: [
        {
          relPath: 'MEMORY.md',
          content: '# Memory\n- keep me\n',
          sha256: 'abc',
          protectedLines: ['- keep me'],
        },
      ],
      maxIndexLines: 200,
      maxIndexBytes: 25_600,
      maxTopicBytes: 65_536,
    });
    expect(prompt).toContain('2026-12-21');
    expect(prompt).toContain('- keep me');
    expect(prompt).toContain('MEMORY.md');
    expect(prompt).toContain('never adds a new claim');
    expect(prompt).toContain('hedged line into a firm one');
  });

  test('server entrypoint wires async AutoDream background tick with coordinator model resolver', () => {
    const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    expect(src).toContain('maybeRunAutoDreamForTeamAsync');
    expect(src).toContain('createCoordinatorAutoDreamResolver');
    expect(src).toContain('createAutoDreamBackgroundTick');
    expect(src).not.toContain('maybeRunAutoDreamForTeam({');
  });
});
