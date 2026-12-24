import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { escapeRegExp } from '@cairn/shared';
import { PhotonImage } from '@silvia-odwyer/photon/photon_rs.js';
import { imageSize } from 'image-size';
import { describe, expect, it } from 'vitest';
import { attachment, chief, chiefMessage, chiefThread, project, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { attachOarWorkerFile } from '../src/services/conversations/agent-attachments.js';
import { ensurePhoton } from '../src/services/conversations/image-preview.js';
import {
  COORDINATOR_ATTACHMENT_IMAGE_MAX_BYTES,
  COORDINATOR_ATTACHMENT_IMAGE_MAX_EDGE,
  COORDINATOR_ATTACHMENT_TEXT_MAX_BYTES,
  ownerReferencedAttachmentIdsInThread,
} from '../src/services/coordinator/coordinator-attachment-tool.js';
import { bootServer, type TestServer } from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';

type McpContent = {
  __mcpContent: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
};

const PNG_BYTES = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
function seedThread(s: TestServer, threadId: string): void {
  const ts = nowMs();
  const chiefId = `chief-${threadId}`;
  s.db
    .insert(chief)
    .values({
      id: chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      watches: [],
      wakes: [],
      createdAt: ts,
    })
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      projectId: null,
      title: 't',
      createdAt: ts,
      updatedAt: ts,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: ts,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
}

function seedAttachment(
  s: TestServer,
  input: { id: string; ext: string; fileName: string; mimeType: string; bytes: Buffer },
): string {
  const storageKey = `${s.team.id}/${input.id}.${input.ext}`;
  const abs = join(s.attachmentsDir, storageKey);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, input.bytes);
  s.db
    .insert(attachment)
    .values({
      id: input.id,
      teamId: s.team.id,
      createdBy: s.user.id,
      fileName: input.fileName,
      mimeType: input.mimeType,
      sizeBytes: input.bytes.length,
      storageKey,
      grantId: `grant-${input.id}`,
      scope: 'message',
      status: 'ready',
      createdAt: nowMs(),
    })
    .run();
  return storageKey;
}

let messageSeq = 0;
function seedMessage(
  s: TestServer,
  threadId: string,
  content: string,
  extra: { role?: 'user' | 'assistant'; origin?: 'user' | 'synthetic'; sentByAgent?: boolean } = {},
): void {
  messageSeq += 1;
  s.db
    .insert(chiefMessage)
    .values({
      id: `msg-${messageSeq}`,
      threadId,
      role: extra.role ?? 'user',
      content,
      projectId: null,
      origin: extra.origin ?? 'user',
      sentByAgent: extra.sentByAgent ?? null,
      createdAt: nowMs(),
    })
    .run();
}

function noiseImage(width: number, height: number, format: 'png' | 'jpeg' = 'png'): Buffer {
  ensurePhoton();
  const image = new PhotonImage(new Uint8Array(randomBytes(width * height * 4)), width, height);
  try {
    return Buffer.from(format === 'png' ? image.get_bytes() : image.get_bytes_jpeg(80));
  } finally {
    image.free();
  }
}

const TINY_PNG = noiseImage(2, 2);
const TINY_JPEG = noiseImage(2, 2, 'jpeg');

describe('coordinator attachment tool', () => {
  it('reads a user-uploaded image attachment referenced in the thread', async () => {
    const s = bootServer();
    const threadId = 'chief-test-thread';
    seedThread(s, threadId);
    const attachmentId = 'lYpprsXLqLgjq1FNCQO7t';
    const storageKey = seedAttachment(s, {
      id: attachmentId,
      ext: 'png',
      fileName: 'pasted-image-1.png',
      mimeType: 'image/png',
      bytes: TINY_PNG,
    });
    seedMessage(s, threadId, `看下这个报错\n![pasted-image-1.png](attachment:${storageKey})`);

    const tool = testCoordinatorMcpTool(s, 'read_attachment', { threadId, sessionId: 'coord-1' });
    for (const ref of [attachmentId, storageKey]) {
      const result = (await tool.invoke({ attachmentId: ref })) as McpContent;
      expect(result.__mcpContent[0]).toEqual({
        type: 'text',
        text: JSON.stringify({
          id: attachmentId,
          filename: 'pasted-image-1.png',
          mimeType: 'image/png',
          sizeBytes: TINY_PNG.length,
        }),
      });
      expect(result.__mcpContent[1]).toEqual({
        type: 'image',
        data: TINY_PNG.toString('base64'),
        mimeType: 'image/png',
      });
    }
  });

  it('only authorizes the owner image in an answered card, even when a choice refers to another image', () => {
    const s = bootServer();
    const threadId = 'card-images';
    seedThread(s, threadId);
    const label = `Option attachment:${s.team.id}/option.png`;
    for (const answeredBy of ['person', 'coordinator']) {
      seedMessage(
        s,
        threadId,
        JSON.stringify({
          kind: 'ask_user_question',
          requestId: `ask-${answeredBy}`,
          status: 'answered',
          answeredBy,
          questions: [{ header: 'Screen', question: 'Which?', options: [{ label }] }],
          answers: [
            {
              header: 'Screen',
              choices: [label],
              attachments: [`![shot.png](attachment:${s.team.id}/${answeredBy}.png)`],
            },
          ],
        }),
        { role: 'assistant' },
      );
    }
    expect(ownerReferencedAttachmentIdsInThread(s.db, s.team.id, threadId)).toEqual(
      new Set(['person']),
    );
  });

  it('rejects an attachment not referenced by a user message in the thread', async () => {
    const s = bootServer();
    const threadId = 'chief-test-thread-2';
    seedThread(s, threadId);
    seedAttachment(s, {
      id: 'att-secret',
      ext: 'png',
      fileName: 'secret.png',
      mimeType: 'image/png',
      bytes: TINY_PNG,
    });
    seedMessage(s, threadId, 'no attachment here');

    const tool = testCoordinatorMcpTool(s, 'read_attachment', { threadId, sessionId: 'coord-2' });
    await expect(tool.invoke({ attachmentId: 'att-secret' })).rejects.toMatchObject({
      status: 403,
    });
  });

  it('does not let assistant, synthetic, agent-sent, or other-thread text authorize a fetch', async () => {
    const s = bootServer();
    const threadId = 'chief-test-thread-3';
    seedThread(s, threadId);
    seedThread(s, 'chief-other-thread');
    const key = seedAttachment(s, {
      id: 'att-leak',
      ext: 'png',
      fileName: 'leak.png',
      mimeType: 'image/png',
      bytes: TINY_PNG,
    });
    const token = `![leak.png](attachment:${key})`;
    seedMessage(s, threadId, token, { role: 'assistant' });
    seedMessage(s, threadId, token, { origin: 'synthetic' });
    seedMessage(s, threadId, token, { sentByAgent: true });
    seedMessage(s, threadId, `![leak.png](attachment:other-team/att-leak.png)`);
    seedMessage(s, 'chief-other-thread', token);

    const tool = testCoordinatorMcpTool(s, 'read_attachment', { threadId, sessionId: 'coord-3' });
    await expect(tool.invoke({ attachmentId: 'att-leak' })).rejects.toMatchObject({ status: 403 });
    await expect(tool.invoke({ attachmentId: 'bad id!' })).rejects.toMatchObject({
      status: 400,
    });
  });

  it('labels image blocks with the sniffed format instead of the declared mime', async () => {
    const s = bootServer();
    const threadId = 'chief-test-thread-4';
    seedThread(s, threadId);
    const key = seedAttachment(s, {
      id: 'att-misnamed',
      ext: 'png',
      fileName: 'photo.png',
      mimeType: 'image/png',
      bytes: TINY_JPEG,
    });
    seedMessage(s, threadId, `![photo.png](attachment:${key})`);

    const tool = testCoordinatorMcpTool(s, 'read_attachment', { threadId, sessionId: 'coord-4' });
    const result = (await tool.invoke({ attachmentId: 'att-misnamed' })) as McpContent;
    expect(result.__mcpContent[1]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
  });

  it('returns metadata only for image formats the model cannot view or corrupt image bytes', async () => {
    const s = bootServer();
    const threadId = 'chief-test-thread-5';
    seedThread(s, threadId);
    const svgKey = seedAttachment(s, {
      id: 'att-svg',
      ext: 'svg',
      fileName: 'logo.svg',
      mimeType: 'image/svg+xml',
      bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>'),
    });
    const brokenKey = seedAttachment(s, {
      id: 'att-broken',
      ext: 'png',
      fileName: 'broken.png',
      mimeType: 'image/png',
      bytes: PNG_BYTES,
    });
    seedMessage(
      s,
      threadId,
      `![logo.svg](attachment:${svgKey})\n![broken.png](attachment:${brokenKey})`,
    );

    const tool = testCoordinatorMcpTool(s, 'read_attachment', { threadId, sessionId: 'coord-5' });
    for (const id of ['att-svg', 'att-broken']) {
      const result = (await tool.invoke({ attachmentId: id })) as Record<string, unknown>;
      expect(result.__mcpContent).toBeUndefined();
      expect(result).toMatchObject({ id, viewable: false });
      expect(result.content).toBeUndefined();
    }
  });

  it('downscales an image too large for the provider into a bounded jpeg', async () => {
    const s = bootServer();
    const threadId = 'chief-test-thread-6';
    seedThread(s, threadId);
    const big = noiseImage(2000, 1200);
    expect(big.length).toBeGreaterThan(COORDINATOR_ATTACHMENT_IMAGE_MAX_BYTES);
    const key = seedAttachment(s, {
      id: 'att-big',
      ext: 'png',
      fileName: 'big.png',
      mimeType: 'image/png',
      bytes: big,
    });
    seedMessage(s, threadId, `![big.png](attachment:${key})`);

    const tool = testCoordinatorMcpTool(s, 'read_attachment', { threadId, sessionId: 'coord-6' });
    const result = (await tool.invoke({ attachmentId: 'att-big' })) as McpContent;
    expect(JSON.parse(result.__mcpContent[0]?.text ?? '{}')).toMatchObject({
      id: 'att-big',
      downscaled: true,
    });
    const block = result.__mcpContent[1];
    expect(block).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
    const bytes = Buffer.from(block?.data ?? '', 'base64');
    expect(bytes.length).toBeLessThanOrEqual(COORDINATOR_ATTACHMENT_IMAGE_MAX_BYTES);
    const info = imageSize(bytes);
    expect(Math.max(info.width, info.height)).toBe(COORDINATOR_ATTACHMENT_IMAGE_MAX_EDGE);
  });

  it('returns text attachments as bounded utf8 and binaries as metadata only', async () => {
    const s = bootServer();
    const threadId = 'chief-test-thread-7';
    seedThread(s, threadId);
    const smallKey = seedAttachment(s, {
      id: 'att-notes',
      ext: 'md',
      fileName: 'notes.md',
      mimeType: 'text/markdown',
      bytes: Buffer.from('# 需求\n- 修复登录'),
    });
    const hugeKey = seedAttachment(s, {
      id: 'att-log',
      ext: 'log',
      fileName: 'server.log',
      mimeType: 'text/plain',
      bytes: Buffer.alloc(COORDINATOR_ATTACHMENT_TEXT_MAX_BYTES + 10, 'a'),
    });
    const pdfKey = seedAttachment(s, {
      id: 'att-pdf',
      ext: 'pdf',
      fileName: 'spec.pdf',
      mimeType: 'application/pdf',
      bytes: Buffer.from('%PDF-1.4 binary'),
    });
    seedMessage(
      s,
      threadId,
      `[notes.md](attachment:${smallKey}) 和 [server.log](attachment:${hugeKey})\n![spec.pdf](attachment:${pdfKey})`,
    );

    const tool = testCoordinatorMcpTool(s, 'read_attachment', { threadId, sessionId: 'coord-7' });
    expect(await tool.invoke({ attachmentId: 'att-notes' })).toEqual({
      id: 'att-notes',
      filename: 'notes.md',
      mimeType: 'text/markdown',
      sizeBytes: Buffer.byteLength('# 需求\n- 修复登录'),
      encoding: 'utf8',
      content: '# 需求\n- 修复登录',
    });
    const log = (await tool.invoke({ attachmentId: 'att-log' })) as Record<string, unknown>;
    expect(log).toMatchObject({ encoding: 'utf8', truncated: true });
    expect((log.content as string).length).toBe(COORDINATOR_ATTACHMENT_TEXT_MAX_BYTES);
    const pdf = (await tool.invoke({ attachmentId: 'att-pdf' })) as Record<string, unknown>;
    expect(pdf).toMatchObject({ id: 'att-pdf', mimeType: 'application/pdf', viewable: false });
    expect(pdf.content).toBeUndefined();
  });

  it('refuses an attachment the owner never referenced, even when a wake prompt names it', async () => {
    const s = bootServer();
    const threadId = 'chief-test-thread-8';
    seedThread(s, threadId);
    seedAttachment(s, {
      id: 'att-report',
      ext: 'md',
      fileName: 'report.md',
      mimeType: 'text/markdown',
      bytes: Buffer.from('# Report'),
    });
    const tool = testCoordinatorMcpTool(s, 'read_attachment', {
      threadId,
      sessionId: 'coord-8',
      turnPrompt: `[wake:settle] provenance=report:todo-1\nReport todo=todo-1 build=build-1 attachment=att-report thread=${threadId} origin=none`,
    });
    await expect(tool.invoke({ attachmentId: 'att-report' })).rejects.toMatchObject({
      status: 403,
    });
  });

  it('extracts owner attachment ids across structured text objects and non-string content rows', () => {
    const s = bootServer();
    const threadId = 'chief-test-thread-9';
    seedThread(s, threadId);
    const structuredKey = `${s.team.id}/att-struct.png`;
    const ignoredKey = `${s.team.id}/att-ignored.png`;
    const fallbackKey = `${s.team.id}/att-fallback.png`;
    const ts = nowMs();

    s.db
      .insert(chiefMessage)
      .values([
        {
          id: 'msg-struct-text',
          threadId,
          role: 'user',
          content: {
            text: `see ![s.png](attachment:${structuredKey})`,
            metadata: `attachment:${ignoredKey}`,
          },
          projectId: null,
          origin: 'user',
          sentByAgent: null,
          createdAt: ts,
        },
        {
          id: 'msg-nonstring-text',
          threadId,
          role: 'user',
          content: { text: 42, extra: `attachment:${fallbackKey}` },
          projectId: null,
          origin: 'user',
          sentByAgent: null,
          createdAt: ts + 1,
        },
        {
          id: 'msg-number-content',
          threadId,
          role: 'user',
          content: 42,
          projectId: null,
          origin: 'user',
          sentByAgent: null,
          createdAt: ts + 2,
        },
      ])
      .run();

    const ids = ownerReferencedAttachmentIdsInThread(s.db, s.team.id, threadId);
    expect(ids.has('att-struct')).toBe(true);
    expect(ids.has('att-ignored')).toBe(false);
    expect(ids.has('att-fallback')).toBe(true);
  });

  it('allows the owning Coordinator thread to read an HTML report uploaded via attach_file even without a token in the worker reply, and refuses other threads', async () => {
    const s = bootServer();
    const threadId = 'chief-test-thread-worker-html';
    const otherThreadId = 'chief-test-thread-other-html';
    seedThread(s, threadId);
    seedThread(s, otherThreadId);

    const store = oarStreamStoreOf(s.ctx);
    const workerSession = (
      await store.createSessionIfAbsent({
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'pi',
        parentChiefThreadId: threadId,
      })
    ).session;
    const ts = nowMs();
    s.db
      .insert(project)
      .values({
        id: 'proj-worker-html',
        teamId: s.team.id,
        name: 'worker-html-proj',
      })
      .run();
    s.db
      .insert(todo)
      .values({
        id: 'todo-worker-html-read',
        teamId: s.team.id,
        projectId: 'proj-worker-html',
        title: 'Generate acceptance report',
        spec: 'Upload HTML report',
        phase: 'building',
        phaseAt: ts,
        seqNum: 1,
        latestBuildId: workerSession.id,
      })
      .run();

    const html = '<!doctype html><html><body><h1>验收报告</h1></body></html>';
    const attached = attachOarWorkerFile(
      { db: s.db, attachmentsDir: s.attachmentsDir, convHub: s.convHub },
      {
        sessionId: workerSession.id,
        requestId: 'worker-html-report-1',
        todoId: 'todo-worker-html-read',
        fileName: 'oar-ff8eb99f5018bf5d3db914f6bc35b920.html',
        contentBase64: Buffer.from(html, 'utf8').toString('base64'),
      },
    );

    const ownerTool = testCoordinatorMcpTool(s, 'read_attachment', {
      threadId,
      sessionId: 'coord-worker-html',
    });
    for (const ref of [attached.id, attached.key]) {
      const read = (await ownerTool.invoke({ attachmentId: ref })) as Record<string, unknown>;
      expect(read).toMatchObject({
        id: attached.id,
        filename: 'oar-ff8eb99f5018bf5d3db914f6bc35b920.html',
        mimeType: 'text/plain',
        encoding: 'utf8',
        content: html,
      });
    }

    const otherTool = testCoordinatorMcpTool(s, 'read_attachment', {
      threadId: otherThreadId,
      sessionId: 'coord-other-html',
    });
    await expect(otherTool.invoke({ attachmentId: attached.id })).rejects.toMatchObject({
      status: 403,
    });
  });
  it('reuses shared escapeRegExp and safely escapes regex metacharacters', () => {
    const special = 'att.[a+b]*(c?^$){1}|\\d';
    const regex = new RegExp(`^${escapeRegExp(special)}$`);
    expect(regex.test(special)).toBe(true);
    expect(regex.test('attXa+b*(c?^$){1}|\\d')).toBe(false);

    const source = readFileSync(
      resolve(import.meta.dirname, '../src/services/coordinator/coordinator-attachment-tool.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/function\s+escapeRegExp\b/);
    expect(source).toMatch(
      /import\s*\{[^}]*\bescapeRegExp\b[^}]*\}\s*from\s*['"]@cairn\/shared['"]/,
    );
  });
});
