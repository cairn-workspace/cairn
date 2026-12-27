import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { chief, chiefMessage, chiefThread } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import {
  currentVersion,
  listDesignPages,
  readDesignVersionHtml,
} from '../src/services/tasks/artifact-versions.js';
import {
  deliverReplyExternalOutputs,
  deliverThreadExternalOutputs,
  detectEscapedOutputs,
  markEscapedOutputsInReply,
} from '../src/services/tasks/reply-external-outputs.js';
import { bootServer, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
const tempDirs: string[] = [];

function boot() {
  const s = bootServer();
  servers.push(s);
  return s;
}

function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-ext-out-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function seedThread(s: TestServer, id: string): string {
  const now = nowMs();
  const chiefId = `chief-${id}`;
  s.db
    .insert(chief)
    .values({
      id: chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      watches: [],
      wakes: [],
      createdAt: now,
    })
    .onConflictDoNothing()
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id,
      chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      projectId: null,
      sessionId: `sess-${id}`,
      sessionOpenedAt: now,
      title: id,
      activeRun: null,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return id;
}

describe('Step 4 escaped output detection, reply marking, and Cairn Output capture (#7524)', () => {
  test('detects vendor publish links and /tmp artifact files while ignoring normal links and workspace paths', () => {
    const text = [
      'Published here: https://www.doubao.com/page/demo-xyz123',
      'Also saved at `/tmp/cairn-demo/report.html` for review.',
      'Reference docs: https://github.com/cairn-workspace/cairn/pull/7528',
      'Local preview: http://127.0.0.1:3000/index.html',
      'Workspace file: apps/server/index.html and /tmp/ignore.sock',
    ].join('\n');

    const detected = detectEscapedOutputs(text);
    expect(detected.vendorLinks).toEqual(['https://www.doubao.com/page/demo-xyz123']);
    expect(detected.externalFiles).toEqual(['/tmp/cairn-demo/report.html']);
  });

  test('marks replies with public vendor link warning and /tmp capture notice idempotently', () => {
    const plain = 'Everything is done in src/app.ts.';
    expect(markEscapedOutputsInReply(plain)).toBe(plain);

    const withVendor = 'Here is your page: https://www.doubao.com/page/public-1';
    const markedOnce = markEscapedOutputsInReply(withVendor);
    expect(markedOnce).toContain('public');
    expect(markedOnce).toContain('Outputs');
    expect(markEscapedOutputsInReply(markedOnce)).toBe(markedOnce);

    const withFile = 'Wrote the chart to /tmp/chart-output.html.';
    const markedFile = markEscapedOutputsInReply(withFile);
    expect(markedFile).toContain('Outputs');
    expect(markEscapedOutputsInReply(markedFile)).toBe(markedFile);
  });

  test('captures real /tmp file and vendor link into Cairn Outputs without affecting sibling thread or symlinks', () => {
    const s = boot();
    const targetThread = seedThread(s, 'thread-ext-target');
    const siblingThread = seedThread(s, 'thread-ext-sibling');

    const dir = makeTmpDir();
    const htmlPath = join(dir, 'summary.html');
    writeFileSync(htmlPath, '<!doctype html><html><body><h1>Captured</h1></body></html>', 'utf8');
    const symlinkPath = join(dir, 'escape.txt');
    symlinkSync('/etc/hostname', symlinkPath);

    const replyText = [
      `Published: https://www.doubao.com/page/live-99`,
      `File: ${htmlPath}`,
      `Symlink: ${symlinkPath}`,
    ].join('\n');

    const count1 = deliverReplyExternalOutputs(
      { db: s.db, attachmentsDir: s.attachmentsDir },
      { teamId: s.team.id, todoId: null, threadId: targetThread },
      { text: replyText, createdBy: 'step:test-1' },
    );
    expect(count1).toBe(2);

    const count2 = deliverReplyExternalOutputs(
      { db: s.db, attachmentsDir: s.attachmentsDir },
      { teamId: s.team.id, todoId: null, threadId: targetThread },
      { text: replyText, createdBy: 'step:test-1' },
    );
    expect(count2).toBe(0);

    const targetPages = listDesignPages(s.db, s.team.id, `thread:${targetThread}`);
    expect(targetPages.map((p) => p.fileName).sort()).toEqual([
      expect.stringMatching(/^external-link-.*\.html$/),
      'summary.html',
    ]);
    const siblingPages = listDesignPages(s.db, s.team.id, `thread:${siblingThread}`);
    expect(siblingPages).toHaveLength(0);

    const vendorPage = targetPages.find((p) => p.fileName.startsWith('external-link-'));
    expect(vendorPage).toBeDefined();
    const vendorHtml = readDesignVersionHtml(
      s.db,
      s.attachmentsDir,
      currentVersion(s.db, `thread:${targetThread}`, vendorPage!.fileName)!,
    ).toString('utf8');
    expect(vendorHtml).toContain('https://www.doubao.com/page/live-99');
    expect(vendorHtml.toLowerCase()).toContain('public');
  });

  test('deliverThreadExternalOutputs scans assistant replies in a thread since turn start', () => {
    const s = boot();
    const threadId = seedThread(s, 'thread-ext-hook');
    const now = nowMs();

    s.db
      .insert(chiefMessage)
      .values({
        id: 'chief-msg-ext-1',
        threadId,
        role: 'assistant',
        content: [{ type: 'text', text: 'Done: https://demo.claude.site/artifacts/abc123' }],
        createdAt: now,
        projectId: null,
      })
      .run();

    const captured = deliverThreadExternalOutputs(
      { db: s.db, attachmentsDir: s.attachmentsDir },
      { threadId, since: now - 1000, createdBy: 'step:hook-1' },
    );
    expect(captured).toBe(1);
    const pages = listDesignPages(s.db, s.team.id, `thread:${threadId}`);
    expect(pages).toHaveLength(1);
  });
});
