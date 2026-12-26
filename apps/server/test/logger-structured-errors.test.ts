import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createServerLogger, diagnosticsOfLogger } from '../src/lib/logger.js';

const tempDirs: string[] = [];

afterEach(() => {
  delete process.env.CAIRN_SERVER_ERROR_EVENT_LOG;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('forwardServerLogEvent structured error details (#7332)', () => {
  test('preserves err/error details and scalar context IDs alongside msg across sibling entities while redacting secrets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-logger-7332-'));
    tempDirs.push(dir);
    const logFile = join(dir, 'structured-errors.jsonl');
    process.env.CAIRN_SERVER_ERROR_EVENT_LOG = logFile;

    const secret = 'sk-live-secret-token-7332';
    const logger = createServerLogger([secret], { level: 'info' }, { write: () => {} });

    const errA = Object.assign(new Error(`ECONNREFUSED http://127.0.0.1:9?token=${secret}`), {
      code: 'ECONNREFUSED',
    });
    logger.error(
      {
        component: 'coordinator',
        err: errA,
        threadId: 'thread-alpha',
        sessionId: 'sess-alpha',
        todoId: 'todo-alpha',
        teamId: 'team-alpha',
        projectId: 'proj-alpha',
      },
      'coordinator thread prewarm failed',
    );

    logger.warn(
      {
        component: 'provider',
        error: `quota exhausted for ${secret}`,
        threadId: 'thread-beta',
        sessionId: 'sess-beta',
      },
      'provider request failed',
    );

    const ring = diagnosticsOfLogger(logger);
    expect(ring).toBeDefined();
    const recent = ring!.snapshot().errors;
    expect(recent).toHaveLength(2);

    const lines = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toHaveLength(2);

    const firstMsg = String(lines[0]?.message ?? '');
    expect(firstMsg).toContain('coordinator thread prewarm failed');
    expect(firstMsg).toContain('ECONNREFUSED');
    expect(firstMsg).toContain('threadId=thread-alpha');
    expect(firstMsg).toContain('sessionId=sess-alpha');
    expect(firstMsg).toContain('todoId=todo-alpha');
    expect(firstMsg).toContain('teamId=team-alpha');
    expect(firstMsg).toContain('projectId=proj-alpha');
    expect(firstMsg).not.toContain('thread-beta');
    expect(firstMsg).not.toContain(secret);
    expect(firstMsg).toContain('[REDACTED]');

    const secondMsg = String(lines[1]?.message ?? '');
    expect(secondMsg).toContain('provider request failed');
    expect(secondMsg).toContain('quota exhausted');
    expect(secondMsg).toContain('threadId=thread-beta');
    expect(secondMsg).toContain('sessionId=sess-beta');
    expect(secondMsg).not.toContain('thread-alpha');
    expect(secondMsg).not.toContain(secret);
    expect(secondMsg).toContain('[REDACTED]');

    expect(recent[0]?.message).toContain('quota exhausted');
    expect(recent[0]?.message).toContain('threadId=thread-beta');
    expect(recent[1]?.message).toContain('ECONNREFUSED');
    expect(recent[1]?.message).toContain('threadId=thread-alpha');
  });
});
