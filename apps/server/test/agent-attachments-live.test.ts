import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { attachment, message, project, session, todo } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import {
  attachmentMime,
  attachOarWorkerFile,
} from '../src/services/conversations/agent-attachments.js';
import { bootServer } from './helpers.js';

type TestServer = ReturnType<typeof bootServer>;

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const PDF_BYTES = Buffer.from('%PDF-1.4\n');
const TEXT_BYTES = Buffer.from('hello, cairn\n', 'utf8');
const STATIC_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>',
  'utf8',
);
const SCRIPT_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  'utf8',
);
const HANDLER_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
  'utf8',
);
const CONTROL_BYTES = Buffer.from([0x68, 0x00, 0x69]);
const INVALID_UTF8 = Buffer.from([0xff, 0xfe]);

const VALID_FILES: Array<[label: string, fileName: string, bytes: Buffer, mimeType: string]> = [
  ['a UTF-8 text file', 'notes.md', TEXT_BYTES, 'text/plain'],
  ['a PNG image', 'shot.png', PNG_BYTES, 'image/png'],
  ['a PDF document', 'paper.pdf', PDF_BYTES, 'application/pdf'],
];

const MISMATCHED_CONTENT: Array<[label: string, fileName: string, bytes: Buffer]> = [
  ['PNG bytes under a .pdf extension', 'fake.pdf', PNG_BYTES],
  ['PDF bytes under a .png extension', 'fake.png', PDF_BYTES],
  ['JPEG bytes under a .txt extension', 'fake.txt', JPEG_BYTES],
];

const UNSAFE_CONTENT: Array<[label: string, fileName: string, bytes: Buffer]> = [
  ['an SVG that carries a script', 'evil.svg', SCRIPT_SVG],
  ['an SVG that carries an event handler', 'evil.svg', HANDLER_SVG],
  ['binary control characters', 'notes.txt', CONTROL_BYTES],
];

function expectHttpStatus(fn: () => unknown, status: number): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(HttpError);
  if (caught instanceof HttpError) expect(caught.status).toBe(status);
}

function seedWorkerSession(s: TestServer): { sessionId: string; todoId: string } {
  const projectId = newRecordId();
  const todoId = newRecordId();
  const sessionId = newRecordId();
  const at = nowMs();
  s.db.insert(project).values({ id: projectId, name: 'attachment-test', teamId: s.team.id }).run();
  s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId,
      title: 'attach a file',
      phase: 'building',
      phaseAt: at,
      seqNum: 1,
      output: 'code',
      latestBuildId: sessionId,
    })
    .run();
  s.db
    .insert(session)
    .values({
      id: sessionId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      status: 'active',
      runEpoch: 1,
      epochCursors: {},
      createdAt: at,
      updatedAt: at,
    })
    .run();
  return { sessionId, todoId };
}

describe('attachmentMime', () => {
  test('classifies a valid PNG by its magic bytes', () => {
    expect(attachmentMime('shot.png', PNG_BYTES)).toBe('image/png');
  });

  test('classifies a valid JPEG by its magic bytes', () => {
    expect(attachmentMime('shot.jpg', JPEG_BYTES)).toBe('image/jpeg');
  });

  test('classifies a valid PDF by its header', () => {
    expect(attachmentMime('paper.pdf', PDF_BYTES)).toBe('application/pdf');
  });

  test('serves valid UTF-8 text as text/plain, application/json, or application/xml', () => {
    expect(attachmentMime('notes.md', TEXT_BYTES)).toBe('text/plain');
    expect(attachmentMime('data.json', Buffer.from('{"ok":true}'))).toBe('application/json');
    expect(attachmentMime('data.xml', Buffer.from('<root/>'))).toBe('application/xml');
  });

  test('accepts a static SVG as image/svg+xml', () => {
    expect(attachmentMime('drawing.svg', STATIC_SVG)).toBe('image/svg+xml');
  });

  test.each(MISMATCHED_CONTENT)('rejects %s with 400', (_label, fileName, bytes) => {
    expectHttpStatus(() => attachmentMime(fileName, bytes), 400);
  });

  test.each(UNSAFE_CONTENT)('rejects %s with 400', (_label, fileName, bytes) => {
    expectHttpStatus(() => attachmentMime(fileName, bytes), 400);
  });

  test('rejects bytes that are not valid UTF-8', () => {
    expectHttpStatus(() => attachmentMime('notes.txt', INVALID_UTF8), 400);
  });

  test('rejects invalid JSON', () => {
    expectHttpStatus(() => attachmentMime('data.json', Buffer.from('{')), 400);
  });
});

describe('attachOarWorkerFile', () => {
  for (const [label, fileName, bytes, mimeType] of VALID_FILES) {
    test(`persists ${label} to disk, DB, and session message`, () => {
      const s = bootServer();
      const { sessionId, todoId } = seedWorkerSession(s);
      const res = attachOarWorkerFile(
        { db: s.db, attachmentsDir: s.attachmentsDir, convHub: s.convHub },
        {
          sessionId,
          requestId: newRecordId(),
          todoId,
          fileName,
          contentBase64: bytes.toString('base64'),
        },
      );
      expect(res.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
      expect(readFileSync(join(s.attachmentsDir, res.key))).toEqual(bytes);
      const row = s.db.select().from(attachment).where(eq(attachment.id, res.id)).get();
      expect(row?.mimeType).toBe(mimeType);
      expect(row?.todoId).toBe(todoId);
      const msg = s.db
        .select()
        .from(message)
        .where(eq(message.id, `attachment-output-${sessionId}`))
        .get();
      expect(msg?.content).toBe(res.token);
    });
  }

  test('is idempotent for identical requestId and rejects conflicting payload', () => {
    const s = bootServer();
    const { sessionId, todoId } = seedWorkerSession(s);
    const deps = { db: s.db, attachmentsDir: s.attachmentsDir, convHub: s.convHub };
    const reqId = newRecordId();
    const first = attachOarWorkerFile(deps, {
      sessionId,
      requestId: reqId,
      todoId,
      fileName: 'notes.md',
      contentBase64: TEXT_BYTES.toString('base64'),
    });
    const second = attachOarWorkerFile(deps, {
      sessionId,
      requestId: reqId,
      todoId,
      fileName: 'notes.md',
      contentBase64: TEXT_BYTES.toString('base64'),
    });
    expect(second).toEqual(first);
    expectHttpStatus(
      () =>
        attachOarWorkerFile(deps, {
          sessionId,
          requestId: reqId,
          todoId,
          fileName: 'notes.md',
          contentBase64: Buffer.from('different').toString('base64'),
        }),
      409,
    );
  });

  test('rejects non-canonical base64 and empty payloads', () => {
    const s = bootServer();
    const { sessionId, todoId } = seedWorkerSession(s);
    const deps = { db: s.db, attachmentsDir: s.attachmentsDir, convHub: s.convHub };
    expectHttpStatus(
      () =>
        attachOarWorkerFile(deps, {
          sessionId,
          requestId: newRecordId(),
          todoId,
          fileName: 'notes.md',
          contentBase64: 'not!valid!base64',
        }),
      400,
    );
    expectHttpStatus(
      () =>
        attachOarWorkerFile(deps, {
          sessionId,
          requestId: newRecordId(),
          todoId,
          fileName: 'notes.md',
          contentBase64: '',
        }),
      400,
    );
  });
});
