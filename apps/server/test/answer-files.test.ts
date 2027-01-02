import { newChiefThreadId } from '@cairn/shared';
import { describe, expect, onTestFinished, test } from 'vitest';
import { attachment, chiefMessage, chiefThread, project, session } from '../src/db/schema.js';
import { newUuidv7, nowMs } from '../src/lib/ids.js';
import { formatWakeFile, withAnswerFiles } from '../src/runtime/coordinator/answer-files.js';
import { ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import { bootServer, insertMachine } from './helpers.js';

function boot() {
  const s = bootServer();
  onTestFinished(() => s.dispose());
  const chiefId = ensureChief({ db: s.db, hub: s.ctx.hub, user: s.user }, s.team.id).id;
  const machineId = insertMachine(s, { name: 'files' });
  const conversation = (sessionId: string) => {
    const id = newChiefThreadId(newUuidv7());
    s.db.insert(project).values({ id: sessionId, name: sessionId, teamId: s.team.id }).run();
    s.db
      .insert(chiefThread)
      .values({
        id,
        chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        projectId: sessionId,
        title: sessionId,
        createdAt: 1,
        updatedAt: 1,
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: 1,
        toolDefHashes: {},
        toolResultHashes: {},
      })
      .run();
    s.db
      .insert(session)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'antigravity',
        machineId,
        parentChiefThreadId: id,
        status: 'completed',
        runEpoch: 1,
        epochCursors: {},
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    return id;
  };
  const threadId = conversation('sess-1');
  conversation('sess-2');
  let clock = 1000;
  const file = (id: string, fileName: string, sessionId = 'sess-1') => {
    clock += 1;
    s.db
      .insert(attachment)
      .values({
        id,
        teamId: s.team.id,
        grantId: `grant-${id}`,
        scope: 'deliverable',
        status: 'ready',
        fileName,
        mimeType: 'text/html',
        sizeBytes: 1,
        storageKey: `team/${id}.html`,
        createdBy: `oar-session:${sessionId}`,
        createdAt: clock,
      })
      .run();
  };
  const says = (id: string, content: string) =>
    s.db
      .insert(chiefMessage)
      .values({ id, threadId, role: 'assistant', content, createdAt: nowMs() })
      .run();
  const answer = (input: { wake?: string[]; named?: string[]; text?: string }) =>
    withAnswerFiles(s.db, {
      teamId: s.team.id,
      threadId,
      text: input.text ?? 'Found it.',
      named: input.named ?? [],
      wakePrompt:
        input.wake === undefined
          ? null
          : `Files: ${input.wake.map((id) => formatWakeFile('a file', id)).join(', ')}.`,
    });
  return { file, says, answer };
}

describe('files come with the words about them (#9486)', () => {
  test('the answer to a wake carries the files the wake tells of, and no older draft', () => {
    const { file, answer } = boot();
    file('draft', 'draft.html');
    file('report', 'report.html');
    expect(answer({ wake: ['report'] })).toBe(
      'Found it.\n\n![report.html](attachment:team/report.html)',
    );
    expect(answer({ wake: [] })).toBe('Found it.');
    expect(answer({})).toBe('Found it.');
  });

  test('a file of a Worker in another conversation stays there', () => {
    const { file, answer } = boot();
    file('other', 'other.html', 'sess-2');
    expect(answer({ wake: ['other'], named: ['other'] })).toBe('Found it.');
  });

  test('a wake does not bring a file the conversation or a question card shows already', () => {
    const { file, says, answer } = boot();
    file('told', 'told.html');
    file('asked', 'asked.html');
    file('fresh', 'fresh.html');
    says('chief-msg-1', 'Earlier.\n\n![told.html](attachment:team/told.html)');
    says('ask-1', JSON.stringify({ kind: 'ask_user', attachments: [{ attachmentId: 'asked' }] }));
    expect(answer({ wake: ['asked', 'fresh'], named: ['told'] })).toBe(
      'Found it.\n\n![fresh.html](attachment:team/fresh.html)',
    );
  });

  test('the owner who asks for a file again gets it again', () => {
    const { file, says, answer } = boot();
    file('told', 'told.html');
    says('chief-msg-1', 'Earlier.\n\n![told.html](attachment:team/told.html)');
    expect(answer({ named: ['told'] })).toBe(
      'Found it.\n\n![told.html](attachment:team/told.html)',
    );
  });

  test('of two versions the later one comes, once', () => {
    const { file, answer } = boot();
    file('v1', 'report.html');
    file('v2', 'report.html');
    expect(answer({ wake: ['v2', 'v1'], named: ['v2'] })).toBe(
      'Found it.\n\n![report.html](attachment:team/v2.html)',
    );
  });

  test('the older version stays away when a card shows the later one', () => {
    const { file, says, answer } = boot();
    file('v1', 'report.html');
    file('v2', 'report.html');
    says('ask-1', JSON.stringify({ kind: 'ask_user', attachments: [{ attachmentId: 'v2' }] }));
    expect(answer({ wake: ['v1', 'v2'], named: ['v1', 'v2'] })).toBe('Found it.');
  });

  test('a file the answer places itself is not added below it', () => {
    const { file, answer } = boot();
    file('report', 'report.html');
    const text = 'See ![report.html](attachment:team/report.html) for the numbers.';
    expect(answer({ wake: ['report'], text })).toBe(text);
  });

  test('a file name holds no brackets, line breaks or secrets in the link', () => {
    const { file, answer } = boot();
    file('odd', 'summary[v1]\nfinal.html');
    file('secret', `sk-${'A'.repeat(28)}.html`);
    expect(answer({ wake: ['odd', 'secret'] })).toBe(
      'Found it.\n\n![summary v1  final.html](attachment:team/odd.html)\n![REDACTED.html](attachment:team/secret.html)',
    );
  });
});
