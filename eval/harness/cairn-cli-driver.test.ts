import { existsSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { build, message, project, todo } from '../../apps/server/src/db/schema.js';
import { newRecordId, nowMs } from '../../apps/server/src/lib/ids.js';
import { insertMachine, seedRoute } from '../../apps/server/test/helpers.js';
import { type CairnCliDriver, startCairnCliDriver } from './cairn-cli-driver.js';

const activeDrivers: CairnCliDriver[] = [];

async function bootDriver(): Promise<CairnCliDriver> {
  const driver = await startCairnCliDriver();
  activeDrivers.push(driver);
  return driver;
}

afterEach(async () => {
  while (activeDrivers.length > 0) {
    await activeDrivers.pop()?.close();
  }
});

describe('cairn-cli-driver end-to-end against live scratch Cairn Server', () => {
  test('status, ls, auth rejection, and task lifecycle round-trip execute over real HTTP client', async () => {
    const driver = await bootDriver();
    expect(existsSync(driver.homeDir)).toBe(true);

    const badAuth = await driver.exec(['status', '--json'], {
      env: { CAIRN_TOKEN: 'wrong-owner-token' },
    });
    expect(badAuth.code).not.toBe(0);
    expect((badAuth.json as { ok?: boolean }).ok).toBe(false);

    const statusRes = await driver.status({ json: true });
    expect(statusRes.code, statusRes.stderr).toBe(0);
    expect(statusRes.json).toMatchObject({
      ok: true,
      transport: 'http',
      target: driver.baseUrl,
      tasks: { total: 0, active: 0 },
    });

    const emptyLs = await driver.ls({ json: true });
    expect(emptyLs.code, emptyLs.stderr).toBe(0);
    expect(emptyLs.json).toEqual({ tasks: [] });

    const missingPrompt = await driver.run('', { noWait: true, json: true });
    expect(missingPrompt.code).not.toBe(0);
    expect(missingPrompt.json).toMatchObject({ ok: false, code: 'MISSING_PROMPT' });

    seedRoute(driver.server, 'coordinator');
    const machineId = insertMachine(driver.server, { name: 'eval-runner', kind: 'local' });
    const unsubMachine = driver.server.machineHub.subscribeMachine(
      driver.server.team.id,
      machineId,
      () => {},
    );
    try {
      const projectId = newRecordId();
      driver.server.db
        .insert(project)
        .values({
          id: projectId,
          teamId: driver.server.team.id,
          name: 'eval-project',
          repoKind: 'local',
          localPath: driver.homeDir,
        })
        .run();

      const runRes = await driver.run('Verify headless CLI parity', {
        workspace: projectId,
        title: 'CLI parity task',
        noWait: true,
        json: true,
      });
      expect(runRes.code, runRes.stderr).toBe(0);
      const created = runRes.json as { ok: boolean; taskId: string };
      expect(created.ok).toBe(true);
      expect(created.taskId).toBeTruthy();

      const listed = await driver.ls({ json: true });
      expect(listed.code, listed.stderr).toBe(0);
      expect(
        (listed.json as { tasks: Array<{ id: string }> }).tasks.some(
          (item) => item.id === created.taskId,
        ),
      ).toBe(true);

      const convId = newRecordId();
      const ts = nowMs();
      driver.server.db
        .insert(build)
        .values({
          id: convId,
          todoId: created.taskId,
          withPlan: false,
          prevPhase: 'todo',
          triggerSource: 'user',
          createdAt: ts,
        })
        .run();
      driver.server.db
        .update(todo)
        .set({ phase: 'building', latestBuildId: convId })
        .where(eq(todo.id, created.taskId))
        .run();

      const sendRes = await driver.send(created.taskId, 'Include eval score', { json: true });
      expect(sendRes.code, sendRes.stderr).toBe(0);
      expect(sendRes.json).toMatchObject({ ok: true, todoId: created.taskId });

      driver.server.db
        .insert(message)
        .values({
          id: newRecordId(),
          conversationId: convId,
          role: 'assistant',
          content: 'score=1.00',
          actor: 'agent',
          createdAt: ts + 1,
        })
        .run();
      driver.server.db.update(todo).set({ phase: 'done' }).where(eq(todo.id, created.taskId)).run();

      const logsRes = await driver.logs(created.taskId, { json: true });
      expect(logsRes.code, logsRes.stderr).toBe(0);
      expect(logsRes.stdout).toContain('score=1.00');

      const waitRes = await driver.wait(created.taskId, { json: true, timeoutMs: 5_000 });
      expect(waitRes.code, waitRes.stderr).toBe(0);
      expect(waitRes.json).toMatchObject({
        ok: true,
        taskId: created.taskId,
        phase: 'done',
      });
      expect((waitRes.json as { output: string }).output).toContain('score=1.00');
    } finally {
      unsubMachine();
    }

    const homeDir = driver.homeDir;
    await driver.close();
    await driver.close();
    expect(existsSync(homeDir)).toBe(false);
  });

  test('driver wrappers expose chat, history, stopChat, steer, memoryLs, memoryCompaction, and question controls', async () => {
    const driver = await bootDriver();
    seedRoute(driver.server, 'coordinator');
    const emptyHistory = await driver.history({ json: true });
    expect(emptyHistory.code, emptyHistory.stderr).toBe(0);
    expect(emptyHistory.json).toMatchObject({ ok: true, threadId: null, messages: [] });

    const chatRes = await driver.chat('driver hello', { json: true });
    expect(chatRes.code, chatRes.stderr).toBe(0);
    const threadId = (chatRes.json as { threadId: string }).threadId;
    expect(threadId).toBeTruthy();

    const histRes = await driver.history({ thread: threadId, limit: 10, json: true });
    expect(histRes.code, histRes.stderr).toBe(0);
    expect(histRes.json).toMatchObject({ ok: true, threadId });

    const memRes = await driver.memoryLs({ json: true });
    expect(memRes.code, memRes.stderr).toBe(0);
    expect(memRes.json).toMatchObject({ ok: true, memories: [] });

    const qRes = await driver.questions({ json: true });
    expect(qRes.code, qRes.stderr).toBe(0);
    expect(qRes.json).toMatchObject({ ok: true, questions: [] });

    const missingApprove = await driver.approve('req_missing', { json: true });
    expect(missingApprove.code).not.toBe(0);
    expect(missingApprove.json).toMatchObject({ ok: false, code: 'QUESTION_NOT_FOUND' });

    const missingDecline = await driver.decline('req_missing', { json: true });
    expect(missingDecline.code).not.toBe(0);
    expect(missingDecline.json).toMatchObject({ ok: false, code: 'QUESTION_NOT_FOUND' });

    const missingAnswer = await driver.answer('req_missing', 'ok', { json: true });
    expect(missingAnswer.code).not.toBe(0);
    expect(missingAnswer.json).toMatchObject({ ok: false, code: 'QUESTION_NOT_FOUND' });

    const missingCompaction = await driver.memoryCompaction('cmp_missing', {
      thread: threadId,
      json: true,
    });
    expect(missingCompaction.code).not.toBe(0);

    const missingSteer = await driver.steer('msg_missing', { thread: threadId, json: true });
    expect(missingSteer.code).not.toBe(0);

    const stopActive = await driver.stopChat({ thread: threadId, json: true });
    expect(stopActive.code, stopActive.stderr).toBe(0);
    expect(stopActive.json).toMatchObject({ ok: true, threadId });

    const stopIdle = await driver.stopChat({ thread: threadId, json: true });
    expect(stopIdle.code).not.toBe(0);
  });
});
