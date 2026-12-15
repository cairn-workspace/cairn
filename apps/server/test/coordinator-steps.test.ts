import { describe, expect, test } from 'vitest';
import { chiefThread, coordinatorInput } from '../src/db/schema.js';
import { ensureChief } from '../src/services/chief-store.js';
import { coordinatorTurnRow } from '../src/services/coordinator-inputs.js';
import { claimPendingChiefStep, serverTurnModel } from '../src/services/coordinator-steps.js';
import { createProvider } from '../src/services/providers.js';
import { bootServer } from './helpers.js';

describe('coordinator-steps (in-server coordinator)', () => {
  test('serverTurnModel resolves only chief steps and claimPendingChiefStep requires in-server pending input', () => {
    const s = bootServer();
    createProvider(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        body: {
          providerId: 'vani',
          label: 'vani',
          baseUrl: 'https://relay.example.test/v1',
          api: 'openai-completions',
          apiKey: 'vani-key',
          models: [{ id: 'm1', name: 'M1' }],
        },
        createdBy: s.user.id,
      },
    );
    const chiefRow = ensureChief(
      { db: s.db, hub: s.hub, machineHub: s.machineHub, user: s.user },
      s.team.id,
    );
    const threadId = 'chief-thread-steps-1';
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: chiefRow.id,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Coordinator steps test',
        sessionId: 'sess-steps-1',
        sessionOpenedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const inputRow = {
      id: 'ci-1',
      stepId: 'step-1',
      threadId,
      conversationId: threadId,
      kind: 'initial' as const,
      ownerMessageIds: [] as string[],
      state: 'pending' as const,
      content: 'hello',
      attempt: 1,
      createdAt: 1,
    };
    s.db.insert(coordinatorInput).values(inputRow).run();

    const stepRow = coordinatorTurnRow(inputRow, { projectId: null });
    expect(serverTurnModel(s.db, s.team.id, stepRow)).toMatchObject({
      provider: 'vani',
      modelId: 'm1',
    });
    expect(serverTurnModel(s.db, s.team.id, { ...stepRow, kind: 'build' })).toBeNull();
    expect(claimPendingChiefStep(s.db, stepRow, { machineId: 'machine-1' })).toBeNull();
    expect(
      claimPendingChiefStep(s.db, { ...stepRow, id: 'step-missing' }, { machineId: null }),
    ).toBeNull();
    const claimed = claimPendingChiefStep(s.db, stepRow, { machineId: null });
    expect(claimed).toMatchObject({ id: 'step-1', status: 'claimed', machineId: null });
  });
});
