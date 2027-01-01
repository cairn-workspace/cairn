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
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalSessionIndex } from '../src/inventory/sessions/local-session-index.js';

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

  it('indexes compressed Codex .jsonl.zst rollouts from sessions and archived_sessions', async () => {
    const home = makeTempHome();
    const activeDir = join(home, '.codex', 'sessions', '2026', '12', '28');
    const archivedDir = join(home, '.codex', 'archived_sessions', '2026', '12');
    mkdirSync(activeDir, { recursive: true });
    mkdirSync(archivedDir, { recursive: true });
    const activeRaw = [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-12-28T09:00:00Z',
        payload: { id: 'codex-zst-active', cwd: '/Users/dev/cairn-zst' },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-28T09:01:00Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Decompress zstd Codex rollout streams' }],
        },
      }),
    ].join('\n');
    const archivedRaw = [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-12-20T09:00:00Z',
        payload: { id: 'codex-zst-archived', cwd: '/Users/dev/cairn-archive' },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-20T09:02:00Z',
        payload: { type: 'user_message', message: 'Archived zstd rollout token zebra99' },
      }),
    ].join('\n');
    writeFileSync(
      join(activeDir, 'rollout-active.jsonl.zst'),
      zstdCompressSync(Buffer.from(activeRaw)),
    );
    writeFileSync(
      join(archivedDir, 'rollout-old.jsonl.zst'),
      zstdCompressSync(Buffer.from(archivedRaw)),
    );
    const index = new LocalSessionIndex({
      dbPath: join(home, 'index', 'sessions.sqlite'),
      userHome: home,
      enabled: true,
    });
    try {
      const stats = await index.scan();
      expect(stats.indexed).toBe(2);
      expect(stats.errors).toBe(0);
      expect(index.search('Decompress', { source: 'codex' })).toHaveLength(1);
      expect(index.search('zebra99', { source: 'codex' })[0]?.sessionId).toBe('codex-zst-archived');
    } finally {
      index.close();
    }
  });

  it('selects newest files by mtimeMs before capping maxFilesPerScan and indexes oversized files without thrashing', async () => {
    const home = makeTempHome();
    const claudeDir = join(home, '.claude', 'projects', 'many');
    mkdirSync(claudeDir, { recursive: true });
    const baseTime = Date.now() - 100_000;
    for (let i = 0; i < 12; i += 1) {
      const file = join(claudeDir, `${String(i).padStart(2, '0')}-session.jsonl`);
      writeFileSync(
        file,
        JSON.stringify({
          type: 'user',
          sessionId: `claude-many-${i}`,
          cwd: '/work/many',
          timestamp: new Date(baseTime + i * 1000).toISOString(),
          message: { content: `Recency marker slotalpha${i}` },
        }),
      );
      const dt = new Date(baseTime + i * 5000);
      utimesSync(file, dt, dt);
    }
    const bigFile = join(claudeDir, 'zz-big.jsonl');
    const bigLines = [
      JSON.stringify({
        type: 'user',
        sessionId: 'claude-big',
        cwd: '/work/big',
        timestamp: new Date(baseTime + 90_000).toISOString(),
        message: { content: 'Opening prompt bigheadmarker' },
      }),
      ...Array.from({ length: 40 }, (_, k) =>
        JSON.stringify({
          type: 'assistant',
          sessionId: 'claude-big',
          cwd: '/work/big',
          timestamp: new Date(baseTime + 90_100 + k).toISOString(),
          message: { content: `Filler ${k} ${'x'.repeat(200)}` },
        }),
      ),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'claude-big',
        cwd: '/work/big',
        timestamp: new Date(baseTime + 95_000).toISOString(),
        message: { content: 'Closing summary bigtailmarker' },
      }),
    ].join('\n');
    writeFileSync(bigFile, bigLines);
    const bigTime = new Date(baseTime + 95_000);
    utimesSync(bigFile, bigTime, bigTime);
    const index = new LocalSessionIndex({
      dbPath: join(home, 'index', 'sessions.sqlite'),
      userHome: home,
      enabled: true,
      maxFilesPerScan: 4,
      maxBytesPerFile: 2048,
    });
    try {
      const first = await index.scan();
      expect(first.indexed).toBe(4);
      expect(index.search('bigheadmarker')).toHaveLength(1);
      expect(index.search('bigtailmarker')).toHaveLength(1);
      expect(index.search('slotalpha11')).toHaveLength(1);
      expect(index.search('slotalpha10')).toHaveLength(1);
      expect(index.search('slotalpha9')).toHaveLength(1);
      expect(index.search('slotalpha0')).toEqual([]);
      expect((await index.scan()).indexed).toBe(0);
    } finally {
      index.close();
    }
  });

  it('ignores unrelated ~/.gemini metadata while indexing OpenCode and Antigravity SQLite sessions', async () => {
    const home = makeTempHome();
    const geminiRoot = join(home, '.gemini');
    const geminiTmpChats = join(geminiRoot, 'tmp', 'projhash', 'chats');
    const opencodeDir = join(home, '.local', 'share', 'opencode');
    const agyCliDir = join(geminiRoot, 'antigravity-cli', 'conversations');
    const agyAcpDir = join(geminiRoot, 'antigravity-acp', 'conversations');
    for (const d of [geminiTmpChats, opencodeDir, agyCliDir, agyAcpDir])
      mkdirSync(d, { recursive: true });
    writeFileSync(
      join(geminiRoot, 'settings.json'),
      JSON.stringify({ sessionId: 'not-a-chat', content: 'SKIPPEDMETADATAXYZ' }),
    );
    writeFileSync(
      join(geminiTmpChats, 'session-tmp.json'),
      JSON.stringify({
        sessionId: 'gemini-tmp-1',
        cwd: '/work/gemini-tmp',
        updatedAt: '2026-12-28T10:00:00Z',
        messages: [{ role: 'user', content: 'Gemini tmp chats token prism77' }],
      }),
    );
    const opencodeDbPath = join(opencodeDir, 'opencode.db');
    const ocDb = new DatabaseSync(opencodeDbPath);
    ocDb.exec(
      'PRAGMA journal_mode = WAL; CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_updated INTEGER); CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT); CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);',
    );
    ocDb
      .prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)')
      .run('oc-sess-1', '/work/opencode-app', 'OpenCode SQLite WAL title', 1766916000000);
    ocDb
      .prepare('INSERT INTO session_message VALUES (?, ?, ?, ?)')
      .run('oc-msg-1', 'oc-sess-1', 1766916001000, JSON.stringify({ role: 'user' }));
    ocDb
      .prepare('INSERT INTO part VALUES (?, ?, ?, ?)')
      .run(
        'oc-part-1',
        'oc-msg-1',
        'oc-sess-1',
        JSON.stringify({ type: 'text', text: 'Investigate opencode WAL snapshot quartz42' }),
      );
    ocDb.close();
    const uriBuf = Buffer.from('file:///work/agy-project', 'utf8');
    const wsField = Buffer.concat([Buffer.from([0x0a, uriBuf.length]), uriBuf]);
    const metaBlob = Buffer.concat([Buffer.from([0x0a, wsField.length]), wsField]);
    const makeAgy = (path: string, text: string) => {
      const db = new DatabaseSync(path);
      db.exec(
        'CREATE TABLE trajectory_metadata_blob (id TEXT, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, data BLOB, metadata BLOB);',
      );
      db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', metaBlob);
      const tb = Buffer.from(text, 'utf8');
      db.prepare('INSERT INTO steps VALUES (?, ?, ?)').run(
        1,
        Buffer.concat([Buffer.from([0x0a, tb.length]), tb]),
        null,
      );
      db.close();
    };
    const agyDbPath = join(agyCliDir, 'conv-cli-1.db');
    const agyAcpDbPath = join(agyAcpDir, 'conv-acp-1.db');
    makeAgy(agyDbPath, 'Antigravity CLI debugging orbit88');
    makeAgy(agyAcpDbPath, 'Antigravity ACP conversation nebula55');
    const index = new LocalSessionIndex({
      dbPath: join(home, 'index', 'sessions.sqlite'),
      userHome: home,
      enabled: true,
    });
    try {
      const stats = await index.scan();
      expect(stats.errors).toBe(0);
      expect(index.search('SKIPPEDMETADATAXYZ')).toEqual([]);
      expect(index.search('prism77', { source: 'gemini' })).toHaveLength(1);
      const ocHits = index.search('quartz42', { source: 'opencode' });
      expect(ocHits).toHaveLength(1);
      expect(ocHits[0]?.sessionId).toBe('oc-sess-1');
      expect(ocHits[0]?.projectCwd).toBe('/work/opencode-app');
      expect(ocHits[0]?.filePath).toBe(`${opencodeDbPath}#oc-sess-1`);
      expect(index.search('orbit88', { source: 'antigravity' })[0]?.filePath).toBe(
        `${agyDbPath}#conv-cli-1`,
      );
      expect(index.search('nebula55', { source: 'antigravity' })[0]?.filePath).toBe(
        `${agyAcpDbPath}#conv-acp-1`,
      );
    } finally {
      index.close();
    }
  });
  it('drains dirty files beyond maxFilesPerScan when prioritizeDirtyCandidates is enabled', async () => {
    const home = makeTempHome();
    const claudeDir = join(home, '.claude', 'projects', 'proj');
    mkdirSync(claudeDir, { recursive: true });
    const baseTime = Date.parse('2026-12-20T00:00:00Z');
    for (let i = 0; i < 8; i += 1) {
      const file = join(claudeDir, `s-${i}.jsonl`);
      writeFileSync(
        file,
        JSON.stringify({
          type: 'user',
          sessionId: `sess-${i}`,
          cwd: '/work/dirty-priority',
          timestamp: new Date(baseTime + i * 1000).toISOString(),
          message: { content: `dirtydraintoken${i}` },
        }),
      );
      const t = new Date(baseTime + i * 1000);
      utimesSync(file, t, t);
    }
    const index = new LocalSessionIndex({
      dbPath: join(home, 'index', 'dirty.sqlite'),
      userHome: home,
      enabled: true,
      maxFilesPerScan: 3,
      maxFileUpdatesPerScan: 2,
      prioritizeDirtyCandidates: true,
    });
    try {
      let totalIndexed = 0;
      let rounds = 0;
      while (index.pendingBacklog() || rounds === 0) {
        const s = await index.scan();
        expect(s.indexed).toBeLessThanOrEqual(2);
        expect(s.removed).toBe(0);
        totalIndexed += s.indexed;
        rounds += 1;
        expect(rounds).toBeLessThan(20);
        if (s.indexed === 0 && !index.pendingBacklog()) break;
      }
      expect(totalIndexed).toBe(8);
      for (let i = 0; i < 8; i += 1) {
        expect(index.search(`dirtydraintoken${i}`)).toHaveLength(1);
      }
      const steady = await index.scan();
      expect(steady.indexed).toBe(0);
      expect(index.pendingBacklog()).toBe(false);
    } finally {
      index.close();
    }
  });

  function seedOpenCodeSessions(home: string, count: number) {
    const opencodeDir = join(home, '.local', 'share', 'opencode');
    mkdirSync(opencodeDir, { recursive: true });
    const dbPath = join(opencodeDir, 'opencode.db');
    const db = new DatabaseSync(dbPath);
    db.exec(
      'CREATE TABLE IF NOT EXISTS session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_updated INTEGER); CREATE TABLE IF NOT EXISTS session_message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT); CREATE TABLE IF NOT EXISTS part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);',
    );
    for (let i = 0; i < count; i += 1) {
      const ts = 1766916000000 + i * 1000;
      db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)').run(
        `ocsess-${i}`,
        '/work/oc-budget',
        `OC init-${i}`,
        ts,
      );
      db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?)').run(
        `m-init-${i}`,
        `ocsess-${i}`,
        ts + 1,
        JSON.stringify({ role: 'user' }),
      );
      db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run(
        `p-init-${i}`,
        `m-init-${i}`,
        `ocsess-${i}`,
        JSON.stringify({ type: 'text', text: `ocbudgettoken${i} body text` }),
      );
    }
    db.close();
    return dbPath;
  }

  it('shares one write budget across OpenCode sessions without deleting deferred rows', async () => {
    const home = makeTempHome();
    seedOpenCodeSessions(home, 10);
    const claudeDir = join(home, '.claude', 'projects', 'proj');
    mkdirSync(claudeDir, { recursive: true });
    for (let i = 0; i < 6; i += 1) {
      writeFileSync(
        join(claudeDir, `f-${i}.jsonl`),
        JSON.stringify({
          type: 'user',
          sessionId: `f-${i}`,
          cwd: '/work/oc-budget',
          timestamp: '2026-12-20T00:00:00Z',
          message: { content: `ocfiletoken${i}` },
        }),
      );
    }
    const index = new LocalSessionIndex({
      dbPath: join(home, 'index', 'budget.sqlite'),
      userHome: home,
      enabled: true,
      maxFileUpdatesPerScan: 4,
      maxAntigravityDbsPerScan: 40,
      prioritizeDirtyCandidates: true,
    });
    try {
      let rounds = 0;
      let totalIndexed = 0;
      while (index.pendingBacklog() || rounds === 0) {
        const s = await index.scan();
        expect(s.indexed).toBeLessThanOrEqual(4);
        expect(s.removed).toBe(0);
        expect(s.errors).toBe(0);
        totalIndexed += s.indexed;
        rounds += 1;
        expect(rounds).toBeLessThan(20);
      }
      expect(totalIndexed).toBe(16);
      for (let i = 0; i < 10; i += 1) expect(index.search(`ocbudgettoken${i}`)).toHaveLength(1);
      for (let i = 0; i < 6; i += 1) expect(index.search(`ocfiletoken${i}`)).toHaveLength(1);
      expect((await index.scan()).indexed).toBe(0);
    } finally {
      index.close();
    }
  });

  it('skips unchanged OpenCode sessions via session metadata signature when the DB changes', async () => {
    const home = makeTempHome();
    const dbPath = seedOpenCodeSessions(home, 6);
    const cold = new LocalSessionIndex({
      dbPath: join(home, 'index', 'hash.sqlite'),
      userHome: home,
      enabled: true,
      maxFileUpdatesPerScan: 2,
    });
    try {
      let guard = 0;
      while (cold.pendingBacklog() || guard === 0) {
        const s = await cold.scan();
        expect(s.indexed).toBeLessThanOrEqual(2);
        guard += 1;
        expect(guard).toBeLessThan(20);
        if (s.indexed === 0 && !cold.pendingBacklog()) break;
      }
      for (let i = 0; i < 6; i += 1) expect(cold.search(`ocbudgettoken${i}`)).toHaveLength(1);
    } finally {
      cold.close();
    }

    const db = new DatabaseSync(dbPath);
    // OpenCode advances session_v2.time_updated when session content changes.
    db.prepare('UPDATE session_v2 SET time_updated = ? WHERE id = ?').run(
      1766917500000,
      'ocsess-2',
    );
    db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run(
      'p-extra-2',
      'm-init-2',
      'ocsess-2',
      JSON.stringify({ type: 'text', text: ' changedpartmarker999' }),
    );
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)').run(
      'ocsess-new',
      '/work/oc-budget',
      'OC new',
      1766917000000,
    );
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?)').run(
      'm-new',
      'ocsess-new',
      1766917001000,
      JSON.stringify({ role: 'user' }),
    );
    db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run(
      'p-new',
      'm-new',
      'ocsess-new',
      JSON.stringify({ type: 'text', text: 'ocnewmarker777' }),
    );
    db.close();
    const future = new Date(Date.now() + 5000);
    utimesSync(dbPath, future, future);

    const warm = new LocalSessionIndex({
      dbPath: join(home, 'index', 'hash.sqlite'),
      userHome: home,
      enabled: true,
      maxFileUpdatesPerScan: 60,
    });
    try {
      const s = await warm.scan();
      expect(s.indexed).toBe(2);
      expect(warm.search('changedpartmarker999')).toHaveLength(1);
      expect(warm.search('ocnewmarker777')).toHaveLength(1);
      for (let i = 0; i < 6; i += 1) {
        if (i !== 2) expect(warm.search(`ocbudgettoken${i}`)).toHaveLength(1);
      }
      expect((await warm.scan()).indexed).toBe(0);
    } finally {
      warm.close();
    }
  });

  it('negative-caches non-indexable files until their signature changes', async () => {
    const home = makeTempHome();
    const claudeDir = join(home, '.claude', 'projects', 'proj');
    mkdirSync(claudeDir, { recursive: true });
    const shell = join(claudeDir, 'shell.jsonl');
    writeFileSync(shell, '{"type":"summary","summary":"only meta no user turns"}\n');
    const index = new LocalSessionIndex({
      dbPath: join(home, 'index', 'neg.sqlite'),
      userHome: home,
      enabled: true,
      maxFileUpdatesPerScan: 60,
      prioritizeDirtyCandidates: true,
    });
    try {
      const first = await index.scan();
      expect(first.indexed).toBe(0);
      expect(index.pendingBacklog()).toBe(false);
      expect((await index.scan()).indexed).toBe(0);
      // Append a real user turn: mtime/size change invalidates the negative cache entry.
      writeFileSync(
        shell,
        '{"type":"summary","summary":"only meta"}\n' +
          JSON.stringify({
            type: 'user',
            sessionId: 'shell-later',
            cwd: '/work/neg',
            timestamp: '2026-12-20T00:00:00Z',
            message: { content: 'laterbecomestext42' },
          }) +
          '\n',
      );
      const future = new Date(Date.now() + 2000);
      utimesSync(shell, future, future);
      const after = await index.scan();
      expect(after.indexed).toBe(1);
      expect(index.search('laterbecomestext42')).toHaveLength(1);
    } finally {
      index.close();
    }
  });
  function seedOpenCodeV2Db(home: string): string {
    const opencodeDir = join(home, '.local', 'share', 'opencode');
    mkdirSync(opencodeDir, { recursive: true });
    const dbPath = join(opencodeDir, 'opencode.db');
    const db = new DatabaseSync(dbPath);
    db.exec(
      'CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_updated INTEGER); ' +
        'CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT); ' +
        'CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT, PRIMARY KEY(message_id, ordinal)); ' +
        'CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);',
    );
    db.close();
    return dbPath;
  }

  it('indexes OpenCode v2 session_part text, skips tool parts, and takes user role from type', async () => {
    const home = makeTempHome();
    const dbPath = seedOpenCodeV2Db(home);
    const t0 = 1766916000000;
    const db = new DatabaseSync(dbPath);
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)').run('ocv2-a', '/work/ocv2', '', t0);
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'm-user-1',
      'ocv2-a',
      'user',
      1,
      t0 + 1,
      t0 + 1,
      JSON.stringify({ text: 'v2userquestionalpha', time: { created: t0 + 1 } }),
    );
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'm-asst-1',
      'ocv2-a',
      'assistant',
      2,
      t0 + 2,
      t0 + 5,
      JSON.stringify({ content: [], finish: 'stop' }),
    );
    const insPart = db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?)');
    insPart.run(
      'm-asst-1',
      'ocv2-a',
      0,
      'text',
      t0 + 3,
      t0 + 4,
      JSON.stringify({ type: 'text', text: 'v2assistantreplybeta omega' }),
    );
    insPart.run(
      'm-asst-1',
      'ocv2-a',
      1,
      'tool',
      t0 + 4,
      t0 + 4,
      JSON.stringify({ type: 'tool', text: 'toolnoisephrasegamma' }),
    );
    db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run(
      'legacy-p1',
      'm-user-1',
      'ocv2-a',
      JSON.stringify({ type: 'text', text: 'wrongv1partdelta' }),
    );
    db.close();

    const index = new LocalSessionIndex({
      dbPath: join(home, 'index', 'v2.sqlite'),
      userHome: home,
      enabled: true,
    });
    try {
      await index.scan();
      const replies = index.search('v2assistantreplybeta');
      expect(replies).toHaveLength(1);
      expect(replies[0]?.title).toContain('v2userquestionalpha');
      expect(index.search('toolnoisephrasegamma')).toHaveLength(0);
      expect(index.search('wrongv1partdelta')).toHaveLength(0);
    } finally {
      index.close();
    }
  });

  it('re-indexes OpenCode v2 appended turns when session_v2.time_updated does not advance', async () => {
    const home = makeTempHome();
    const dbPath = seedOpenCodeV2Db(home);
    const t0 = 1766916000000;
    const db = new DatabaseSync(dbPath);
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)').run(
      'ocv2-b',
      '/work/ocv2',
      'B title',
      t0,
    );
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'm-b1',
      'ocv2-b',
      'user',
      1,
      t0 + 1,
      t0 + 1,
      JSON.stringify({ text: 'firstturnprompt', time: { created: t0 + 1 } }),
    );
    db.close();

    const index = new LocalSessionIndex({
      dbPath: join(home, 'index', 'v2-append.sqlite'),
      userHome: home,
      enabled: true,
      maxFileUpdatesPerScan: 60,
    });
    try {
      await index.scan();
      expect(index.search('lateassistantphrasezeta')).toHaveLength(0);

      const writeDb = new DatabaseSync(dbPath);
      writeDb
        .prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(
          'm-b2',
          'ocv2-b',
          'assistant',
          2,
          t0 + 50000,
          t0 + 60000,
          JSON.stringify({ content: [] }),
        );
      writeDb
        .prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(
          'm-b2',
          'ocv2-b',
          0,
          'text',
          t0 + 50010,
          t0 + 60010,
          JSON.stringify({ type: 'text', text: 'lateassistantphrasezeta answer' }),
        );
      writeDb.close();
      const future = new Date(Date.now() + 5000);
      utimesSync(dbPath, future, future);

      const s = await index.scan();
      expect(s.indexed).toBe(1);
      expect(index.search('lateassistantphrasezeta')).toHaveLength(1);
      const steady = await index.scan();
      expect(steady.indexed).toBe(0);
    } finally {
      index.close();
    }
  });

  it('re-indexes OpenCode v2 in-place session_part text updates without count changes', async () => {
    const home = makeTempHome();
    const dbPath = seedOpenCodeV2Db(home);
    const t0 = 1766916000000;
    const db = new DatabaseSync(dbPath);
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)').run(
      'ocv2-c',
      '/work/ocv2',
      'C title',
      t0,
    );
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'm-c1',
      'ocv2-c',
      'assistant',
      1,
      t0 + 1,
      t0 + 1,
      JSON.stringify({ content: [] }),
    );
    db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'm-c1',
      'ocv2-c',
      0,
      'text',
      t0 + 2,
      t0 + 2,
      JSON.stringify({ type: 'text', text: 'streamstartkappa' }),
    );
    db.close();

    const index = new LocalSessionIndex({
      dbPath: join(home, 'index', 'v2-inplace.sqlite'),
      userHome: home,
      enabled: true,
      maxFileUpdatesPerScan: 60,
    });
    try {
      await index.scan();
      expect(index.search('streamstartkappa')).toHaveLength(1);

      const writeDb = new DatabaseSync(dbPath);
      writeDb
        .prepare(
          'UPDATE session_part SET data = ?, time_updated = ? WHERE message_id = ? AND ordinal = ?',
        )
        .run(
          JSON.stringify({ type: 'text', text: 'streamfinishlambda revised' }),
          t0 + 22222,
          'm-c1',
          0,
        );
      writeDb.close();
      const future = new Date(Date.now() + 5000);
      utimesSync(dbPath, future, future);

      await index.scan();
      expect(index.search('streamfinishlambda')).toHaveLength(1);
      expect(index.search('streamstartkappa')).toHaveLength(0);
    } finally {
      index.close();
    }
  });

  it('drains OpenCode v2 session_part sessions within the shared write budget', async () => {
    const home = makeTempHome();
    const dbPath = seedOpenCodeV2Db(home);
    const t0 = 1766916000000;
    const db = new DatabaseSync(dbPath);
    for (let i = 0; i < 7; i += 1) {
      const sid = `ocv2-budget-${i}`;
      const mid = `m-budget-${i}`;
      db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)').run(
        sid,
        '/work/ocv2',
        `Budget ${i}`,
        t0 + i,
      );
      db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        mid,
        sid,
        'assistant',
        1,
        t0 + i,
        t0 + i,
        JSON.stringify({ content: [] }),
      );
      db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        mid,
        sid,
        0,
        'text',
        t0 + i,
        t0 + i,
        JSON.stringify({ type: 'text', text: `v2budgetparttoken${i}` }),
      );
    }
    db.close();

    const index = new LocalSessionIndex({
      dbPath: join(home, 'index', 'v2-budget.sqlite'),
      userHome: home,
      enabled: true,
      maxFileUpdatesPerScan: 2,
      prioritizeDirtyCandidates: true,
    });
    try {
      let rounds = 0;
      let totalIndexed = 0;
      while (index.pendingBacklog() || rounds === 0) {
        const s = await index.scan();
        expect(s.indexed).toBeLessThanOrEqual(2);
        expect(s.removed).toBe(0);
        totalIndexed += s.indexed;
        rounds += 1;
        expect(rounds).toBeLessThan(10);
      }
      expect(totalIndexed).toBe(7);
      for (let i = 0; i < 7; i += 1) expect(index.search(`v2budgetparttoken${i}`)).toHaveLength(1);
    } finally {
      index.close();
    }
  });
});

describe('local-session-index row parsers', () => {
  it('validates stored session meta and search rows without unsafe casts', async () => {
    const { parseSearchRow, parseStoredSessionMeta } = await import(
      '../src/inventory/sessions/local-session-index.js'
    );
    expect(parseStoredSessionMeta({ file_path: '/tmp/a.jsonl', mtime_ms: 100, size: 42 })).toEqual({
      file_path: '/tmp/a.jsonl',
      mtime_ms: 100,
      size: 42,
    });
    expect(parseStoredSessionMeta({ file_path: 123, mtime_ms: 'bad', size: null })).toBeNull();
    expect(
      parseSearchRow({
        source: 'claude',
        session_id: 's1',
        title: 'Demo',
        project_cwd: '/repo',
        updated_at: 1000,
        summary_excerpt: 'hi',
        file_path: '/tmp/a.jsonl',
        score: -1.5,
      }),
    ).toEqual({
      source: 'claude',
      session_id: 's1',
      title: 'Demo',
      project_cwd: '/repo',
      updated_at: 1000,
      summary_excerpt: 'hi',
      file_path: '/tmp/a.jsonl',
      score: -1.5,
    });
    expect(parseSearchRow({ source: 'unknown-runtime', session_id: 's1' })).toBeNull();
  });
});

describe('session-search CLI validation and NaN limit guard (#9071)', () => {
  it('handles non-finite and fractional search limits without SQLite datatype mismatch', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { LocalSessionIndex } = await import('../src/inventory/sessions/local-session-index.js');
    const dir = mkdtempSync(join(tmpdir(), 'cairn-session-limit-'));
    try {
      const idx = new LocalSessionIndex({
        dbPath: join(dir, 'index.sqlite'),
        userHome: dir,
        enabled: true,
        cairnDirs: [],
      });
      try {
        expect(() => idx.search('hello world', { limit: Number.NaN })).not.toThrow();
        expect(() => idx.search('hello world', { limit: Number.POSITIVE_INFINITY })).not.toThrow();
        expect(() => idx.search('hello world', { limit: 1.5 })).not.toThrow();
      } finally {
        idx.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects invalid --limit and --source values in session-search CLI', async () => {
    const { Command } = await import('commander');
    const { registerSessionSearchCommand } = await import(
      '../src/inventory/sessions/cli-command.js'
    );
    const runParse = async (argv: string[]) => {
      const program = new Command();
      program.exitOverride();
      program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
      registerSessionSearchCommand(program);
      await program.parseAsync(['node', 'cairn', 'session-search', ...argv]);
    };

    await expect(runParse(['--limit', 'abc', 'hello'])).rejects.toThrow(
      /--limit|positive integer/i,
    );
    await expect(runParse(['--limit', '0', 'hello'])).rejects.toThrow(/--limit|positive integer/i);
    await expect(runParse(['--limit', '-2', 'hello'])).rejects.toThrow(/--limit|positive integer/i);
    await expect(runParse(['--limit', '1.5', 'hello'])).rejects.toThrow(
      /--limit|positive integer/i,
    );
    await expect(runParse(['--source', 'invalid', 'hello'])).rejects.toThrow(/--source|claude/i);
  });
});
