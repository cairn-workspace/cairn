import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalSessionIndex } from '../src/sessions/local-session-index.js';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-local-sessions-'));
  tempDirs.push(dir);
  return dir;
}

function snapshotTree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const info = statSync(full);
      out.push(
        `${full}:${entry.isDirectory() ? 'd' : 'f'}:${info.size}:${Math.floor(info.mtimeMs)}`,
      );
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(root);
  return out.sort();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('LocalSessionIndex', () => {
  it('stays idle and returns empty results when opt-in is disabled', async () => {
    const home = makeTempHome();
    const claudeDir = join(home, '.claude', 'projects', 'demo');
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, 's1.jsonl'),
      `${JSON.stringify({
        type: 'user',
        sessionId: 'claude-1',
        cwd: '/work/demo',
        timestamp: '2026-12-24T10:00:00Z',
        message: { content: 'Fix websocket reconnect backoff' },
      })}\n`,
    );

    const index = new LocalSessionIndex({
      dbPath: join(home, 'state', 'sessions.sqlite'),
      userHome: home,
      enabled: false,
    });
    try {
      const stats = await index.scan();
      expect(stats).toEqual({ scanned: 0, indexed: 0, skipped: 0, removed: 0, errors: 0 });
      expect(index.search('websocket')).toEqual([]);
    } finally {
      index.close();
    }
  });

  it('indexes Claude, Codex, and Gemini sessions read-only with CJK and English search', async () => {
    const home = makeTempHome();
    const claudeDir = join(home, '.claude', 'projects', 'demo');
    const codexDir = join(home, '.codex', 'sessions', '2026', '12', '24');
    const geminiDir = join(home, '.gemini', 'chats');
    const cairnRunnerDir = join(home, '.cairn-runner', 'runs');
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(geminiDir, { recursive: true });
    mkdirSync(cairnRunnerDir, { recursive: true });

    const claudeFile = join(claudeDir, 'claude-1.jsonl');
    writeFileSync(
      claudeFile,
      [
        JSON.stringify({
          type: 'user',
          sessionId: 'claude-1',
          cwd: '/Users/dev/cairn',
          timestamp: '2026-12-24T08:00:00Z',
          message: { content: '排查守护进程重连问题' },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'claude-1',
          cwd: '/Users/dev/cairn',
          timestamp: '2026-12-24T08:02:00Z',
          message: {
            content: [
              { type: 'tool_result', text: 'NOISE_TOOL_OUTPUT_SHOULD_NOT_MATCH' },
              { type: 'text', text: '已确认守护进程的心跳退避需要加抖动。' },
            ],
          },
        }),
        '{truncated trailing json line',
      ].join('\n'),
    );

    const codexFile = join(codexDir, 'rollout-1.jsonl');
    writeFileSync(
      codexFile,
      [
        JSON.stringify({
          type: 'session_meta',
          timestamp: '2026-12-24T12:00:00Z',
          payload: { id: 'codex-1', cwd: '/Users/dev/flclash' },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-24T12:01:00Z',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Tune FlClash fallback tolerance' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-24T12:03:00Z',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Changed FlClash tolerance from 150 to 40.' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-24T12:04:00Z',
          payload: {
            type: 'function_call_output',
            output: 'CODEX_FUNCTION_NOISE_999',
          },
        }),
      ].join('\n'),
    );

    const geminiFile = join(geminiDir, 'session-1.json');
    writeFileSync(
      geminiFile,
      JSON.stringify({
        sessionId: 'gemini-1',
        cwd: '/Users/dev/cairn-docs',
        updatedAt: '2026-12-24T14:00:00Z',
        messages: [
          { role: 'user', content: 'Summarize SQLite FTS5 indexing' },
          { role: 'model', content: 'SQLite FTS5 with CJK bigrams handles Chinese recall.' },
        ],
      }),
    );

    const runnerExcludedFile = join(claudeDir, 'runner-owned.jsonl');
    writeFileSync(
      runnerExcludedFile,
      JSON.stringify({
        type: 'user',
        sessionId: 'runner-secret',
        cwd: join(home, '.cairn-dev', 'workspace'),
        timestamp: '2026-12-24T15:00:00Z',
        message: { content: 'RUNNER_SECRET_TOKEN_XYZ' },
      }),
    );

    const sourceRoots = [join(home, '.claude'), join(home, '.codex'), join(home, '.gemini')];
    const beforeSnapshots = sourceRoots.map((root) => snapshotTree(root));

    const index = new LocalSessionIndex({
      dbPath: join(home, 'index', 'sessions.sqlite'),
      userHome: home,
      enabled: true,
      cairnDirs: [cairnRunnerDir],
    });
    try {
      const firstScan = await index.scan();
      expect(firstScan.indexed).toBe(3);
      expect(firstScan.errors).toBe(0);

      const cjkHits = index.search('重连');
      expect(cjkHits).toHaveLength(1);
      expect(cjkHits[0]?.source).toBe('claude');
      expect(cjkHits[0]?.sessionId).toBe('claude-1');
      expect(cjkHits[0]?.projectCwd).toBe('/Users/dev/cairn');
      expect(cjkHits[0]?.filePath).toBe(claudeFile);

      const flclashHits = index.search('FlClash tolerance', { source: 'codex', cwd: 'flclash' });
      expect(flclashHits).toHaveLength(1);
      expect(flclashHits[0]?.sessionId).toBe('codex-1');
      expect(flclashHits[0]?.summaryExcerpt).toContain('tolerance from 150 to 40');

      const geminiHits = index.search('SQLite bigrams');
      expect(geminiHits).toHaveLength(1);
      expect(geminiHits[0]?.source).toBe('gemini');

      expect(index.search('NOISE_TOOL_OUTPUT_SHOULD_NOT_MATCH')).toEqual([]);
      expect(index.search('CODEX_FUNCTION_NOISE_999')).toEqual([]);
      expect(index.search('RUNNER_SECRET_TOKEN_XYZ')).toEqual([]);

      const afterSnapshots = sourceRoots.map((root) => snapshotTree(root));
      expect(afterSnapshots).toEqual(beforeSnapshots);

      const secondScan = await index.scan();
      expect(secondScan.indexed).toBe(0);
      expect(secondScan.skipped).toBeGreaterThanOrEqual(4);

      writeFileSync(
        geminiFile,
        JSON.stringify({
          sessionId: 'gemini-1',
          cwd: '/Users/dev/cairn-docs',
          updatedAt: '2026-12-24T16:00:00Z',
          messages: [
            { role: 'user', content: 'Updated topic' },
            { role: 'model', content: 'Now covers incremental mtime scanning.' },
          ],
        }),
      );
      const future = new Date(Date.now() + 5000);
      utimesSync(geminiFile, future, future);
      const thirdScan = await index.scan();
      expect(thirdScan.indexed).toBe(1);
      expect(index.search('incremental mtime')).toHaveLength(1);
      expect(index.search('SQLite bigrams')).toEqual([]);

      rmSync(codexFile);
      const fourthScan = await index.scan();
      expect(fourthScan.removed).toBe(1);
      expect(index.search('FlClash tolerance')).toEqual([]);
    } finally {
      index.close();
    }
  });
});
