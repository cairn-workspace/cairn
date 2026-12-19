import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  attachment,
  chiefMessage,
  chief as chiefTable,
  chiefThread,
  message,
  project,
  todo,
} from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import {
  attachCoordinatorFile,
  attachmentMime,
  attachWorkerFile,
} from '../src/services/conversations/agent-attachments.js';
import type { MachineDeps } from '../src/services/machines/machine-deps.js';
import { bootServer } from './helpers.js';

type TestServer = ReturnType<typeof bootServer>;

type StepRowFixture = {
  id: string;
  buildId: string;
  status: string;
  scopeProjectId: string | null;
  prompt: string | null;
};

type WorkerFixture = {
  todoRow: typeof todo.$inferSelect;
  stepRow: StepRowFixture;
};

type StoredAttachment = { id: string; key: string; token: string; sha256: string };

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

function testDeps(s: TestServer): MachineDeps {
  return {
    db: s.db,
    hub: s.hub,
    machineHub: s.machineHub,
    convHub: s.convHub,
    box: s.secretBox,
    user: s.user,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
    skillsDir: s.skillsDir,
  };
}

function assertNoStepTable(s: TestServer): void {
  const stepTable = s.db.get<{ name: string }>(
    sql`select name from sqlite_master where type = 'table' and name = 'step'`,
  );
  expect(stepTable).toBeUndefined();
}

function seedWorker(s: TestServer): WorkerFixture {
  const projectId = newRecordId();
  const todoId = newRecordId();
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
    })
    .run();
  const todoRow = s.db.select().from(todo).where(eq(todo.id, todoId)).get();
  if (todoRow === undefined) throw new Error('seeded todo row missing');
  return {
    todoRow,
    stepRow: {
      id: newRecordId(),
      buildId: newRecordId(),
      status: 'claimed',
      scopeProjectId: projectId,
      prompt: null,
    },
  };
}

function seedCoordinator(s: TestServer): typeof chiefThread.$inferSelect {
  const chiefId = newRecordId();
  const threadId = newRecordId();
  const at = nowMs();
  s.db
    .insert(chiefTable)
    .values({ id: chiefId, userId: s.user.id, teamId: s.team.id, createdAt: at })
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'attach a file',
      createdAt: at,
      updatedAt: at,
      sessionId: threadId,
      sessionOpenedAt: at,
    })
    .run();
  const threadRow = s.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
  if (threadRow === undefined) throw new Error('seeded chief thread row missing');
  return threadRow;
}

function coordinatorStep(threadRow: typeof chiefThread.$inferSelect): StepRowFixture {
  return {
    id: newRecordId(),
    buildId: threadRow.id,
    status: 'claimed',
    scopeProjectId: null,
    prompt: null,
  };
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

describe('attachCoordinatorFile', () => {
  test.each(VALID_FILES)(
    'stores %s with its live attachment and chief message rows',
    (_label, fileName, bytes, mimeType) => {
      const s = bootServer();
      try {
        const threadRow = seedCoordinator(s);
        const stepRow = coordinatorStep(threadRow);
        const out = attachCoordinatorFile(testDeps(s), stepRow, threadRow, { fileName, bytes });

        expect(out.id).toBeTruthy();
        expect(out.key).toBe(`${s.team.id}/${out.id}.${fileName.split('.').pop()}`);
        expect(out.token).toBe(`![${fileName}](attachment:${out.key})`);
        expect(out.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));

        const row = s.db.select().from(attachment).where(eq(attachment.id, out.id)).get();
        expect(row).toMatchObject({
          teamId: s.team.id,
          todoId: null,
          fileName,
          mimeType,
          sizeBytes: bytes.length,
          storageKey: out.key,
          createdBy: `step:${stepRow.id}`,
          scope: 'message',
          status: 'ready',
        });
        const chatRow = s.db
          .select()
          .from(chiefMessage)
          .where(eq(chiefMessage.id, `attachment-output-${stepRow.id}`))
          .get();
        expect(chatRow).toMatchObject({
          threadId: threadRow.id,
          role: 'assistant',
          content: out.token,
          projectId: null,
        });
        expect(readFileSync(join(s.attachmentsDir, out.key))).toEqual(bytes);
        assertNoStepTable(s);
      } finally {
        s.dispose();
      }
    },
  );

  test.each([...MISMATCHED_CONTENT, ...UNSAFE_CONTENT])(
    'rejects %s with 400 before writing rows',
    (_label, fileName, bytes) => {
      const s = bootServer();
      try {
        const threadRow = seedCoordinator(s);
        const stepRow = coordinatorStep(threadRow);
        expectHttpStatus(
          () => attachCoordinatorFile(testDeps(s), stepRow, threadRow, { fileName, bytes }),
          400,
        );
        expect(s.db.select().from(attachment).all()).toHaveLength(0);
        expect(s.db.select().from(chiefMessage).all()).toHaveLength(0);
      } finally {
        s.dispose();
      }
    },
  );

  test('requires a claimed turn', () => {
    const s = bootServer();
    try {
      const threadRow = seedCoordinator(s);
      const stepRow = { ...coordinatorStep(threadRow), status: 'pending' };
      expectHttpStatus(
        () =>
          attachCoordinatorFile(testDeps(s), stepRow, threadRow, {
            fileName: 'notes.md',
            bytes: TEXT_BYTES,
          }),
        409,
      );
    } finally {
      s.dispose();
    }
  });

  test('rejects an empty file', () => {
    const s = bootServer();
    try {
      const threadRow = seedCoordinator(s);
      const stepRow = coordinatorStep(threadRow);
      expectHttpStatus(
        () =>
          attachCoordinatorFile(testDeps(s), stepRow, threadRow, {
            fileName: 'notes.md',
            bytes: Buffer.alloc(0),
          }),
        400,
      );
    } finally {
      s.dispose();
    }
  });
});

describe('attachWorkerFile', () => {
  test.each(VALID_FILES)(
    'stores %s with its live attachment and message rows',
    (_label, fileName, bytes, mimeType) => {
      const s = bootServer();
      try {
        const { todoRow, stepRow } = seedWorker(s);
        const raw = attachWorkerFile(testDeps(s), stepRow, todoRow, {
          fileName,
          contentBase64: bytes.toString('base64'),
        });
        const out = JSON.parse(raw) as StoredAttachment;

        expect(out.id).toBeTruthy();
        expect(out.key).toBe(`${s.team.id}/${out.id}.${fileName.split('.').pop()}`);
        expect(out.token).toBe(`![${fileName}](attachment:${out.key})`);
        expect(out.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));

        const row = s.db.select().from(attachment).where(eq(attachment.id, out.id)).get();
        expect(row).toMatchObject({
          teamId: s.team.id,
          todoId: todoRow.id,
          fileName,
          mimeType,
          sizeBytes: bytes.length,
          storageKey: out.key,
          createdBy: `step:${stepRow.id}`,
          scope: 'message',
          status: 'ready',
        });
        const chatRow = s.db
          .select()
          .from(message)
          .where(eq(message.id, `attachment-output-${stepRow.id}`))
          .get();
        expect(chatRow).toMatchObject({
          conversationId: stepRow.buildId,
          role: 'assistant',
          content: out.token,
        });
        expect(readFileSync(join(s.attachmentsDir, out.key))).toEqual(bytes);
        assertNoStepTable(s);
      } finally {
        s.dispose();
      }
    },
  );

  test.each([...MISMATCHED_CONTENT, ...UNSAFE_CONTENT])(
    'rejects %s with 400 before writing rows',
    (_label, fileName, bytes) => {
      const s = bootServer();
      try {
        const { todoRow, stepRow } = seedWorker(s);
        expectHttpStatus(
          () =>
            attachWorkerFile(testDeps(s), stepRow, todoRow, {
              fileName,
              contentBase64: bytes.toString('base64'),
            }),
          400,
        );
        expect(s.db.select().from(attachment).all()).toHaveLength(0);
        expect(s.db.select().from(message).all()).toHaveLength(0);
      } finally {
        s.dispose();
      }
    },
  );

  test('requires a claimed step', () => {
    const s = bootServer();
    try {
      const { todoRow, stepRow } = seedWorker(s);
      const pending = { ...stepRow, status: 'pending' };
      expectHttpStatus(
        () =>
          attachWorkerFile(testDeps(s), pending, todoRow, {
            fileName: 'notes.md',
            contentBase64: TEXT_BYTES.toString('base64'),
          }),
        409,
      );
    } finally {
      s.dispose();
    }
  });

  test('rejects content that is not canonical base64', () => {
    const s = bootServer();
    try {
      const { todoRow, stepRow } = seedWorker(s);
      expectHttpStatus(
        () =>
          attachWorkerFile(testDeps(s), stepRow, todoRow, {
            fileName: 'notes.md',
            contentBase64: 'not base64!!',
          }),
        400,
      );
    } finally {
      s.dispose();
    }
  });
});
