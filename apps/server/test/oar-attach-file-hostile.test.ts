import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ATTACHMENT_MAX_BYTES } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { oarStreamStoreOf } from '../src/routes-oar-streams.js';
import {
  attachOarCoordinatorFile,
  attachOarWorkerFile,
} from '../src/services/agent-attachments.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/chief-store.js';
import { mountCoordinatorMcpServers } from '../src/services/oar-coordinator-mcp.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const ONE_BY_ONE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

describe('OAR attach_file & Coordinator MCP hostile-input regression', () => {
  test('mountCoordinatorMcpServers cleans up s-*.sock when mid-open validation throws', async () => {
    const s = bootServer({ authToken: 'attach-hostile-token' });
    disposables.push(() => s.dispose());
    const socketDirectory = mkdtempSync(join(tmpdir(), 'oar-coord-mcp-abort-'));
    mkdirSync(socketDirectory, { recursive: true, mode: 0o700 });
    disposables.push(() => rmSync(socketDirectory, { recursive: true, force: true }));

    const store = oarStreamStoreOf(s.ctx);
    const coord = await store.createSession({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'antigravity',
    });

    await expect(
      mountCoordinatorMcpServers({
        secretBox: s.secretBox,
        db: s.db,
        store,
        machineHub: {
          isConnected: () => false,
          sendToMachine: () => false,
          connectionId: () => undefined,
          onDisconnect: () => () => {},
        },
        teamId: s.team.id,
        sessionId: coord.id,
        attachmentsDir: s.attachmentsDir,
        socketDirectory,
        externalMcpServers: [
          {
            name: 'bad-env',
            command: 'echo',
            env: { SECRET: 'nope' },
          } as unknown as { name: string; command: string },
        ],
      }),
    ).rejects.toThrow(/credential-free MCP config cannot carry env/);

    expect(existsSync(socketDirectory)).toBe(true);
    expect(readdirSync(socketDirectory).filter((entry) => entry.startsWith('s-'))).toEqual([]);
  });

  test('attachOarCoordinatorFile & attachOarWorkerFile reject empty, oversized, invalid base64, path-traversal, and dedupe identical SHA-256 artifacts', async () => {
    const s = bootServer({ authToken: 'attach-hostile-token-2' });
    disposables.push(() => s.dispose());

    const store = oarStreamStoreOf(s.ctx);
    const coord = await store.createSession({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'antigravity',
    });
    const worker = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
    });

    // Empty file rejected
    expect(() =>
      attachOarCoordinatorFile(
        { db: s.db, attachmentsDir: s.attachmentsDir },
        { sessionId: coord.id, threadId: 'chief-1', fileName: 'empty.txt', contentBase64: '' },
      ),
    ).toThrow(/1 byte to the 10 MiB/);

    expect(() =>
      attachOarWorkerFile(
        { db: s.db, attachmentsDir: s.attachmentsDir, convHub: s.ctx.convHub },
        {
          sessionId: worker.id,
          requestId: 'empty-upload',
          fileName: 'empty.txt',
          contentBase64: '',
        },
      ),
    ).toThrow(/1 byte to the 10 MiB/);

    // Oversized (> 10 MiB) rejected
    const oversized = Buffer.alloc(ATTACHMENT_MAX_BYTES + 1, 0x41).toString('base64');
    expect(() =>
      attachOarCoordinatorFile(
        { db: s.db, attachmentsDir: s.attachmentsDir },
        {
          sessionId: coord.id,
          threadId: 'chief-1',
          fileName: 'big.txt',
          contentBase64: oversized,
        },
      ),
    ).toThrow(/10 MiB attachment cap/);

    // Invalid base64 rejected
    expect(() =>
      attachOarCoordinatorFile(
        { db: s.db, attachmentsDir: s.attachmentsDir },
        {
          sessionId: coord.id,
          threadId: 'chief-1',
          fileName: 'bad.txt',
          contentBase64: 'not!valid!base64===',
        },
      ),
    ).toThrow(/valid base64/);

    // Path traversal fileName rejected
    expect(() =>
      attachOarCoordinatorFile(
        { db: s.db, attachmentsDir: s.attachmentsDir },
        {
          sessionId: coord.id,
          threadId: 'chief-1',
          fileName: '../../etc/passwd.txt',
          contentBase64: Buffer.from('x').toString('base64'),
        },
      ),
    ).toThrow(/invalid fileName/);

    // Missing session rejected
    expect(() =>
      attachOarCoordinatorFile(
        { db: s.db, attachmentsDir: s.attachmentsDir },
        {
          sessionId: 'missing-session',
          threadId: 'chief-1',
          fileName: 'ok.txt',
          contentBase64: Buffer.from('x').toString('base64'),
        },
      ),
    ).toThrow(/OAR session/);

    // SHA-256 dedupe on artifact versionSeq
    const thread = coordinatorThreadRow(
      { db: s.db, hub: s.ctx.hub, user: s.user },
      ensureChief({ db: s.db, hub: s.ctx.hub, user: s.user }, s.team.id),
    );
    const v1 = attachOarCoordinatorFile(
      { db: s.db, attachmentsDir: s.attachmentsDir },
      {
        sessionId: coord.id,
        threadId: thread.id,
        fileName: 'preview.png',
        contentBase64: ONE_BY_ONE_PNG.toString('base64'),
      },
    );
    expect(v1.versionSeq).toBe(1);
    expect(existsSync(join(s.attachmentsDir, v1.key))).toBe(true);

    const vDup = attachOarCoordinatorFile(
      { db: s.db, attachmentsDir: s.attachmentsDir },
      {
        sessionId: coord.id,
        threadId: thread.id,
        fileName: 'preview.png',
        contentBase64: ONE_BY_ONE_PNG.toString('base64'),
      },
    );
    expect(vDup.sha256).toBe(v1.sha256);
    expect(vDup.versionSeq).toBeNull();
  });
});
