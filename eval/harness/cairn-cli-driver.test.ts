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
});
