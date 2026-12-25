import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { chiefMessage, chiefThread, project, session, todo } from '../src/db/schema.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import { findThread, readThread } from '../src/services/coordinator/thread-search-index.js';
import { bootServer } from './helpers.js';

const tempDirs: string[] = [];

function makeStreamsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-worker-search-'));
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

function writeJsonl(streamsDir: string, sessionId: string, rows: unknown[]): void {
  writeFileSync(
    join(streamsDir, `${sessionId}.jsonl`),
    `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`,
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('worker-thread scoped search', () => {
  it('indexes clean worker dialogue, strips tool noise, enforces scope, and reads worker turns', async () => {
    const s = bootServer();
    try {
      const streamsDir = makeStreamsDir();
      const now = Date.now();
      const chiefRow = ensureChief(
        { db: s.db, hub: s.hub, machineHub: s.machineHub, convHub: s.convHub, user: s.user },
        s.team.id,
      );
      const projectId = 'proj-worker-search-1';
      s.db
        .insert(project)
        .values({ id: projectId, teamId: s.team.id, name: 'Worker Search Project' })
        .run();

      s.db
        .insert(chiefThread)
        .values({
          id: 'th-chief-1',
          chiefId: chiefRow.id,
          userId: s.user.id,
          teamId: s.team.id,
          projectId: projectId,
          title: 'Coordinator Planning',
          createdAt: now - 20_000,
          updatedAt: now - 10_000,
          sessionRuntime: 'pi',
          sessionId: 'sess-th-chief-1',
          sessionOpenedAt: now - 20_000,
        })
        .run();
      s.db
        .insert(chiefMessage)
        .values({
          id: 'msg-chief-1',
          threadId: 'th-chief-1',
          role: 'assistant',
          content: 'We discussed heartbeat backoff and reconnect jitter.',
          createdAt: now - 10_000,
        })
        .run();

      s.db
        .insert(session)
        .values({
          id: 'sess-worker-1',
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'claude',
          runtimeSessionId: null,
          machineId: null,
          projectId: projectId,
          status: 'opening',
          runEpoch: 1,
          nextGlobalSeq: 4,
          epochCursors: {},
          checkpointEveryRecords: 1000,
          createdAt: now - 5_000,
          updatedAt: now - 1_000,
        })
        .run();

      s.db
        .insert(todo)
        .values({
          id: 'todo-w1',
          teamId: s.team.id,
          projectId: projectId,
          title: 'Fix reconnect backoff',
          phaseAt: now - 1_000,
          seqNum: 42,
          latestBuildId: 'sess-worker-1',
        })
        .run();

      writeJsonl(streamsDir, 'sess-worker-1', [
        {
          v: 1,
          sessionId: 'sess-worker-1',
          runEpoch: 1,
          oarSeq: 1,
          globalSeq: 1,
          at: now - 4_000,
          kind: 'user',
          payload: { text: '排查心跳重连退避逻辑' },
        },
        {
          v: 1,
          sessionId: 'sess-worker-1',
          runEpoch: 1,
          oarSeq: 2,
          globalSeq: 2,
          at: now - 3_000,
          kind: 'tool',
          payload: { tool: 'bash', stdout: 'TOOL_STDOUT_NOISE_999' },
        },
        {
          v: 1,
          sessionId: 'sess-worker-1',
          runEpoch: 1,
          oarSeq: 3,
          globalSeq: 3,
          at: now - 2_000,
          kind: 'assistant',
          payload: { text: 'Added jitter to reconnect backoff in daemon client.' },
        },
      ]);

      const allHits = findThread(s.db, {
        teamId: s.team.id,
        query: 'reconnect backoff',
        scope: 'all',
        streamsDir,
      });
      expect(allHits.hits.some((h) => h.kind === 'chief' && h.threadId === 'th-chief-1')).toBe(
        true,
      );
      expect(allHits.hits.some((h) => h.kind === 'worker' && h.threadId === 'sess-worker-1')).toBe(
        true,
      );

      const chiefOnly = findThread(s.db, {
        teamId: s.team.id,
        query: 'reconnect backoff',
        scope: 'chief',
        streamsDir,
      });
      expect(chiefOnly.hits.every((h) => h.kind === 'chief')).toBe(true);

      const workerOnly = findThread(s.db, {
        teamId: s.team.id,
        query: '重连',
        scope: 'worker',
        streamsDir,
      });
      expect(workerOnly.hits).toHaveLength(1);
      expect(workerOnly.hits[0]?.kind).toBe('worker');
      expect(workerOnly.hits[0]?.title).toBe('Fix reconnect backoff');

      const toolNoise = findThread(s.db, {
        teamId: s.team.id,
        query: 'TOOL_STDOUT_NOISE_999',
        scope: 'worker',
        streamsDir,
      });
      expect(toolNoise.hits).toHaveLength(0);

      const readBack = readThread(s.db, {
        teamId: s.team.id,
        threadId: 'sess-worker-1',
        streamsDir,
      });
      expect(readBack.kind).toBe('worker');
      expect(readBack.totalMessages).toBe(2);
      expect(readBack.messages[0]?.text).toContain('排查心跳重连退避逻辑');
      expect(readBack.messages[1]?.text).toContain('jitter to reconnect backoff');
    } finally {
      await s.dispose();
    }
  });
});
