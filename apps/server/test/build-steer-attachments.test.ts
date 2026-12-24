import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  attachment,
  build,
  chiefMessage,
  machine,
  project,
  session as sessionTable,
  todo,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { oarWorkerDispatchOf } from '../src/services/oar/oar-worker-dispatch-context.js';
import { forwardWorkerQuestions } from '../src/services/oar/worker-question-forward.js';
import { forwardCardId, writeWorkerQuestion } from '../src/services/oar/worker-question-store.js';
import { sendBuildSteer } from '../src/services/tasks/build-steer.js';
import { answerForwardedCard } from '../src/services/tasks/thread-message.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const PNG_BYTES = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);

function seedMachine(s: TestServer, name: string): { id: string; token: string } {
  const id = insertMachine(s, { name });
  const token = `tok-${id}`;
  s.db
    .update(machine)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machine.id, id))
    .run();
  return { id, token };
}

function seedProject(s: TestServer, name: string, repoKind: 'local' | null = 'local'): string {
  const id = newRecordId();
  s.db
    .insert(project)
    .values({
      id,
      teamId: s.team.id,
      name,
      repoKind,
      baseBranch: 'main',
    })
    .run();
  return id;
}

function seedImageAttachment(s: TestServer, id: string, fileName = 'shot.png'): string {
  const storageKey = `${s.team.id}/${id}.png`;
  const abs = join(s.attachmentsDir, storageKey);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, PNG_BYTES);
  s.db
    .insert(attachment)
    .values({
      id,
      teamId: s.team.id,
      createdBy: s.user.id,
      fileName,
      mimeType: 'image/png',
      sizeBytes: PNG_BYTES.length,
      storageKey,
      grantId: `grant-${id}`,
      scope: 'message',
      status: 'ready',
      createdAt: nowMs(),
    })
    .run();
  return storageKey;
}

function seedLiveWorker(
  s: TestServer,
  input: { machineId: string; projectId: string },
): { sessionId: string; todoId: string } {
  const ts = nowMs();
  const sessionId = newRecordId();
  const todoId = newRecordId();
  s.db
    .insert(sessionTable)
    .values({
      id: sessionId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'claude',
      machineId: input.machineId,
      projectId: input.projectId,
      status: 'active',
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords: 1000,
      createdAt: ts,
      updatedAt: ts,
    })
    .run();
  s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId: input.projectId,
      seqNum: 1,
      title: 'Fix card bug',
      spec: 'Investigate wrong card',
      phase: 'building',
      phaseAt: ts,
      latestBuildId: sessionId,
      createdBy: s.user.id,
      ownerId: s.user.id,
    })
    .run();
  return { sessionId, todoId };
}

function seedColdBuild(
  s: TestServer,
  input: { projectId: string; spec: string },
): { buildId: string; todoId: string } {
  const ts = nowMs();
  const buildId = newRecordId();
  const todoId = newRecordId();
  s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId: input.projectId,
      seqNum: 1,
      title: 'Continue task',
      spec: input.spec,
      phase: 'done',
      phaseAt: ts,
      latestBuildId: buildId,
      createdBy: s.user.id,
      ownerId: s.user.id,
    })
    .run();
  s.db
    .insert(build)
    .values({
      id: buildId,
      todoId,
      withPlan: false,
      prevPhase: 'queued',
      triggerSource: 'user',
      retryAttempt: 0,
      createdAt: ts,
    })
    .run();
  return { buildId, todoId };
}

function buildDeps(s: TestServer) {
  return {
    db: s.db,
    user: s.user,
    hub: s.hub,
    convHub: s.convHub,
    machineHub: s.machineHub,
    oarWorkers: () => oarWorkerDispatchOf(s.ctx),
  };
}

describe('sendBuildSteer attachment grants', () => {
  test('live human steer grants verified attachments and ignores nonexistent ids', async () => {
    const s = bootServer();
    const runner = seedMachine(s, 'mac-steer-human');
    s.machineHub.subscribeMachine(s.team.id, runner.id, () => {});
    const projectId = seedProject(s, 'cairn');
    const { sessionId } = seedLiveWorker(s, { machineId: runner.id, projectId });
    const realKey = seedImageAttachment(s, 'real-steer-att', 'real.png');
    const missingKey = `${s.team.id}/missing-steer-att.png`;

    await sendBuildSteer(
      buildDeps(s),
      sessionId,
      {
        content: `check ![real.png](attachment:${realKey}) and attachment:${missingKey}`,
        clientMessageId: 'cm-live-human-1',
      },
      { human: true },
    );

    const granted = oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId)?.grantedAttachmentIds;
    expect(granted).toContain('real-steer-att');
    expect(granted).not.toContain('missing-steer-att');
  });

  test('live synthetic steer does not grant attachments', async () => {
    const s = bootServer();
    const runner = seedMachine(s, 'mac-steer-synth');
    s.machineHub.subscribeMachine(s.team.id, runner.id, () => {});
    const projectId = seedProject(s, 'cairn');
    const { sessionId } = seedLiveWorker(s, { machineId: runner.id, projectId });
    const spoofKey = seedImageAttachment(s, 'spoof-live-att', 'spoof.png');

    await sendBuildSteer(
      buildDeps(s),
      sessionId,
      {
        content: `synthetic note attachment:${spoofKey}`,
        clientMessageId: 'cm-live-synth-1',
      },
      { actor: 'Coordinator' },
    );

    const granted =
      oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId)?.grantedAttachmentIds ?? [];
    expect(granted).not.toContain('spoof-live-att');
  });

  test('forwarded card grants the uploaded image but not an attachment in the selected label', async () => {
    const s = bootServer();
    const runner = seedMachine(s, 'mac-cold-card');
    s.machineHub.subscribeMachine(s.team.id, runner.id, () => {});
    const projectId = seedProject(s, 'cairn-scratch', null);
    const { buildId, todoId } = seedColdBuild(s, { projectId, spec: 'Review screenshot' });
    const label = `Use attachment:${seedImageAttachment(s, 'option-att')}`;
    const token = `![screen.png](attachment:${seedImageAttachment(s, 'uploaded-att')})`;
    const deps = buildDeps(s);
    const requestId = 'wq-forward-image';
    writeWorkerQuestion(
      deps,
      buildId,
      requestId,
      {
        kind: 'ask_user_question',
        requestId,
        status: 'pending',
        questions: [{ header: 'Image', question: 'Which?', options: [{ label }] }],
        answers: null,
      },
      nowMs(),
    );
    const task = s.db.select().from(todo).where(eq(todo.id, todoId)).get()!;
    forwardWorkerQuestions(deps, task);
    const id = forwardCardId(requestId);
    const card = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, id)).get()!;
    await answerForwardedCard(deps, s.team.id, {
      threadId: card.threadId,
      requestId: id,
      answers: [{ header: 'Image', choices: [label], attachments: [token] }],
    });
    const grants = oarStreamStoreOf(s.ctx).readSessionMetadata(buildId)?.grantedAttachmentIds ?? [];
    expect(grants).not.toContain('option-att');
    expect(grants).toContain('uploaded-att');
  });

  test('cold human continuation grants attachments from both follow-up text and todo spec', async () => {
    const s = bootServer();
    const runner = seedMachine(s, 'mac-cold-human');
    s.machineHub.subscribeMachine(s.team.id, runner.id, () => {});
    const projectId = seedProject(s, 'cairn-scratch', null);
    const specKey = seedImageAttachment(s, 'spec-cold-att', 'spec.png');
    const followupKey = seedImageAttachment(s, 'followup-cold-att', 'followup.png');
    const { buildId } = seedColdBuild(s, {
      projectId,
      spec: `original spec ![spec.png](attachment:${specKey})`,
    });

    await sendBuildSteer(
      buildDeps(s),
      buildId,
      {
        content: `follow up ![followup.png](attachment:${followupKey})`,
        clientMessageId: 'cm-cold-human-1',
      },
      { human: true },
    );

    const granted =
      oarStreamStoreOf(s.ctx).readSessionMetadata(buildId)?.grantedAttachmentIds ?? [];
    expect(granted).toContain('followup-cold-att');
    expect(granted).toContain('spec-cold-att');
  });

  test('cold synthetic continuation does not grant attachments', async () => {
    const s = bootServer();
    const runner = seedMachine(s, 'mac-cold-synth');
    s.machineHub.subscribeMachine(s.team.id, runner.id, () => {});
    const projectId = seedProject(s, 'cairn-scratch', null);
    const specKey = seedImageAttachment(s, 'spec-synth-att', 'spec.png');
    const followupKey = seedImageAttachment(s, 'followup-synth-att', 'followup.png');
    const { buildId } = seedColdBuild(s, {
      projectId,
      spec: `spec attachment:${specKey}`,
    });

    await sendBuildSteer(
      buildDeps(s),
      buildId,
      {
        content: `retry note attachment:${followupKey}`,
        clientMessageId: 'cm-cold-synth-1',
      },
      { actor: 'Coordinator' },
    );

    const granted =
      oarStreamStoreOf(s.ctx).readSessionMetadata(buildId)?.grantedAttachmentIds ?? [];
    expect(granted).not.toContain('followup-synth-att');
    expect(granted).not.toContain('spec-synth-att');
  });
});
