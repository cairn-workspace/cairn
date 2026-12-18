import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { oarWorkerDispatchRequestSchema, oarWorkerInputRequestSchema } from '@cairn/shared';
import { expect, test } from 'vitest';
import { bootServer, postProject, req } from './helpers.js';

const REPO = join(import.meta.dirname, '..', '..', '..');
const ROOTS = ['apps/server/src', 'packages/shared/src'];
const OWNER_TEXT_FIELD =
  /^\s*(prompt|text|title|content|name|message|question|description|instruction|note|label|summary|reason|body)\??:\s*(z\.string\(\)[^,]*)/;
const BLANK_GUARDED = /trim\(\)|nonBlank|\.regex\(|\.uuid|\.email|\.url\(\)|\.datetime/;

// A bare z.string() here is deliberate: the field is machine-originated, a document or clipboard
// whose empty value is legal, optional metadata a blank clears, or a title the server derives.
const BARE_ALLOWED: Record<string, string> = {
  'patchSecretBodySchema.description': 'optional metadata; blank clears it',
  'setSecretBodySchema.description': 'optional metadata; blank clears it',
  'patchProjectBodySchema.description': 'optional metadata; blank clears it',
  'updateGlobalInstructionsBodySchema.content': 'a document; blank clears it',
  'patchMemoryBodySchema.content': 'a document; blank empties it',
  'skillFileBodySchema.content': 'a file body; empty files are legal',
  'computerClipboardBodySchema.text': 'clipboard text may be empty',
  'scheduleInputSchema.prompt': 'only a Coordinator-thread schedule needs one, refined separately',
  'createTodoBodySchema.title': 'blank means the server derives the title; refined with spec',
  'automationsToolInputSchema.reason': 'optional agent note',
  'oarHostToolSecretBodySchema.name': 'sent by the worker runtime',
  'oarHostToolApprovalBodySchema.text': 'sent by the worker runtime',
  'machineToolRelayBodySchema.name': 'sent by a runner',
  'machineToolResultBodySchema.message': 'sent by a runner',
  'machineEnrollBodySchema.name': 'sent by a runner',
  'machineEnrollStartBodySchema.name': 'sent by a runner',
  'machineOarSessionStatusBodySchema.message': 'sent by a runner',
  'machineTranscriptDeltaBodySchema.text': 'sent by a runner',
  'machineThinkingDeltaBodySchema.text': 'sent by a runner',
  'machineUploadUrlsBodySchema.name': 'sent by a runner',
};

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (path.endsWith('.ts') && !path.endsWith('.test.ts')) out.push(path);
  }
  return out;
}

function balancedBlock(src: string, start: number): string {
  let depth = 0;
  let started = false;
  let end = start;
  for (; end < src.length; end += 1) {
    const char = src[end] as string;
    if ('({['.includes(char)) {
      depth += 1;
      started = true;
    } else if (')}]'.includes(char)) depth -= 1;
    else if (char === ';' && started && depth <= 0) break;
  }
  const block = src.slice(start, end);
  const nextTopLevel = block.search(/\n(?:export )?(?:const|function|type|interface) /);
  return nextTopLevel === -1 ? block : block.slice(0, nextTopLevel);
}

function bareOwnerTextFields(): string[] {
  const found: string[] = [];
  for (const root of ROOTS) {
    for (const file of sources(join(REPO, root))) {
      const src = readFileSync(file, 'utf8');
      const declaration =
        /(?:const\s+(\w*(?:Body|Request|Input)Schema\w*)\s*=|(?:parseWith|zodJson)\(\s*(?=z\.))/g;
      for (let match = declaration.exec(src); match !== null; match = declaration.exec(src)) {
        const owner = match[1] ?? 'inline';
        const block = balancedBlock(src, match.index + match[0].length);
        for (const line of block.split('\n')) {
          const field = OWNER_TEXT_FIELD.exec(line);
          if (field !== null && !BLANK_GUARDED.test(field[2] as string)) {
            found.push(`${owner}.${field[1]} (${relative(REPO, file)})`);
          }
        }
      }
    }
  }
  return found;
}

test('owner-entered text in a request schema is nonBlankText, never a bare z.string()', () => {
  const unexpected = bareOwnerTextFields().filter((entry) => {
    const key = entry.slice(0, entry.indexOf(' ('));
    return BARE_ALLOWED[key] === undefined;
  });
  expect(unexpected).toEqual([]);
});

test('whitespace-only prompt and text are refused by the worker request schemas', () => {
  expect(oarWorkerDispatchRequestSchema.safeParse({ prompt: '   ' }).success).toBe(false);
  expect(oarWorkerInputRequestSchema.safeParse({ text: '\t\n' }).success).toBe(false);
  expect(oarWorkerDispatchRequestSchema.safeParse({ prompt: ' go ' }).success).toBe(true);
});

test('POST /api/oar/worker-sessions answers 400 to a whitespace-only prompt', async () => {
  const s = bootServer();
  try {
    const res = await req(s.app, 'POST', '/api/oar/worker-sessions', { prompt: '   ' });
    expect(res.status).toBe(400);
  } finally {
    s.dispose();
  }
});

test('a task needs a title or a spec: both blank is a 400', async () => {
  const s = bootServer();
  try {
    const projectId = await postProject(s.app, 'blank-task', {
      localPath: '/tmp/cairn-blank-task',
    });
    const url = `/api/projects/${projectId}/todos`;
    expect((await req(s.app, 'POST', url, { title: '', spec: '  ' })).status).toBe(400);
    expect((await req(s.app, 'POST', url, { title: '', spec: 'do it' })).status).toBe(201);
  } finally {
    s.dispose();
  }
});
