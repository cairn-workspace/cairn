import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type MachineStreamEvent,
  machineOarWorkerCredentialResponseSchema,
  machineOarWorkerEventSchema,
  RUNNER_PROTOCOL_VERSION,
} from '@cairn/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { machine, project, provider, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { dispatchOarWorker } from '../src/services/oar/oar-worker-dispatch.js';
import { writeTopModels } from '../src/services/providers/top-models.js';
import { bootServer, req } from './helpers.js';

describe('s178: runner-side failure causes reach task trace & task card + no remote server path leak', () => {
  const dirs: string[] = [];
  const disposers: Array<() => void> = [];

  afterEach(() => {
    for (const fn of disposers.splice(0)) fn();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  const FOUR_RUNNER_CAUSES = [
    {
      label: 'tw-dev disk below 5120 MB floor',
      failure: 'limit_reached',
      reason: 'workspace disk 5104 MB is below floor 5120 MB',
      code: 'config',
      traceFailure: 'limit_reached',
    },
    {
      label: 'hot-update runner bundle missing deleted temp jiti module',
      failure: 'runtime_exited',
      reason:
        "Cannot find module '/home/xmon/.cache/ctl/cairn-hot-update-MMdPh6/node_modules/jiti/lib/jiti.mjs'",
      code: 'runtime_exited',
      traceFailure: 'runtime_exited',
    },
    {
      label: 'remote runner EACCES on leaked Linux pi-agent path',
      failure: 'runtime_exited',
      reason:
        "EACCES: permission denied, mkdir '/home/xmon/.cairn-server/server/pi-agent/coord-eKKX4'",
      code: 'runtime_exited',
      traceFailure: 'runtime_exited',
    },
    {
      label: 'deleted verify repo workspace prepare failure',
      failure: 'runtime_exited',
      reason:
        "workspace prepare failed: git clone failed (exit 128): fatal: repository '/home/xmon/.cache/ctl/s121-repo' does not exist",
      code: 'runtime_exited',
      traceFailure: 'runtime_exited',
    },
    {
      label: 'provider rejects the model credential with a raw 401 body',
      failure: 'unknown',
      reason: '401: {"type":"authentication_error","message":"Invalid credential"}',
      code: 'auth',
      traceFailure: 'auth',
    },
  ] as const;

  it.each(FOUR_RUNNER_CAUSES)(
    'surfaces "$label" in words on both GET /api/teams/:teamId/runs/:id and GET /api/tasks',
    async ({ failure, reason, code, traceFailure }) => {
      const homeDir = mkdtempSync(join(tmpdir(), 's178-causes-'));
      dirs.push(homeDir);
      const s = bootServer({ homeDir });
      disposers.push(() => s.dispose());
      const teamId = s.team.id;
      const now = nowMs();

      const rawToken = 'tok_runner_s178_1234567890abcdef';
      const machineId = 'mach_s178_runner';
      s.db
        .insert(machine)
        .values({
          id: machineId,
          teamId,
          name: 'tw-dev-s178',
          tokenHash: createHash('sha256').update(rawToken).digest('hex'),
          online: true,
          capabilities: {
            mcpServers: [],
            skills: [],
            runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          },
          lastSeenAt: now,
        })
        .run();

      const projectId = 'proj_s178_1';
      s.db
        .insert(project)
        .values({
          id: projectId,
          teamId,
          name: 's178-proj',
          repoKind: 'local',
          localPath: '/tmp/s178-proj',
          localMachineId: machineId,
          baseBranch: 'main',
        })
        .run();

      const store = oarStreamStoreOf(s.ctx);
      const created = await store.createSession({
        teamId,
        kind: 'worker',
        runtime: 'pi',
        machineId,
      });
      store.writeSessionMetadata(created.id, {
        prompt: 'Run real Cairn task',
        projectId,
        model: 'opencode-go/iceman-contributor-free',
      });

      const todoId = 'todo_s178_1';
      s.db
        .insert(todo)
        .values({
          id: todoId,
          teamId,
          projectId,
          seqNum: 1,
          title: `Task for ${failure}`,
          spec: 'Verify failure reason surfaces on task card',
          phase: 'building',
          phaseAt: now,
          latestBuildId: created.id,
          v: 1,
        })
        .run();

      const runnerAuth = { Authorization: `Bearer ${rawToken}` };
      const appendRes = await s.app.request(`/api/machine/oar/sessions/${created.id}/append`, {
        method: 'POST',
        headers: { ...runnerAuth, 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: created.id,
          runEpoch: 1,
          records: [
            {
              oarSeq: 0,
              at: now + 10,
              kind: 'error',
              payload: {
                event: 'runner_refused',
                outcome: 'failed',
                failure,
                reason,
                message: reason,
                model: 'opencode-go/iceman-contributor-free',
              },
            },
          ],
        }),
      });
      expect(appendRes.status).toBe(200);

      const statusRes = await s.app.request(`/api/machine/oar/sessions/${created.id}/status`, {
        method: 'POST',
        headers: { ...runnerAuth, 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: created.id,
          runEpoch: 1,
          status: 'failed',
        }),
      });
      expect(statusRes.status).toBe(200);

      const traceRes = await req(s.app, 'GET', `/api/teams/${teamId}/runs/${created.id}`);
      expect(traceRes.status).toBe(200);
      const traceJson: unknown = await traceRes.json();
      expect(traceJson).toMatchObject({
        status: 'failed',
        failure: {
          text: `${traceFailure}: ${reason}`,
        },
      });

      const todoRes = await req(s.app, 'GET', `/api/todos/${todoId}`);
      expect(todoRes.status).toBe(200);
      const todoJson: unknown = await todoRes.json();
      expect(todoJson).toMatchObject({
        id: todoId,
        phase: 'failed',
        failureReason: reason,
        failureCode: code,
        failureError: {
          code: failure,
          message: reason,
        },
      });

      const tasksRes = await req(s.app, 'GET', `/api/tasks?teamId=${encodeURIComponent(teamId)}`);
      expect(tasksRes.status).toBe(200);
      const tasksJson = (await tasksRes.json()) as {
        entries: Array<{
          kind: string;
          id?: string;
          failureReason?: string;
          failureCode?: string;
        }>;
      };
      const matchedEntry = tasksJson.entries.find((e) => e.kind === 'todo' && e.id === todoId);
      expect(matchedEntry).toBeDefined();
      expect(matchedEntry?.failureReason).toBe(reason);
      expect(matchedEntry?.failureCode).toBe(code);
    },
  );

  it('never leaks server filesystem dataDir or PI_CODING_AGENT_DIR into oar.worker frames dispatched to a remote runner', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 's178-noleak-'));
    dirs.push(tmp);
    const serverHome = join(tmp, 'linux-server-home');

    const s = bootServer({ homeDir: serverHome });
    disposers.push(() => s.dispose());
    const teamId = s.team.id;
    const now = nowMs();

    s.db
      .insert(provider)
      .values({
        id: 'prov-opencode-go',
        teamId,
        kind: 'custom',
        providerId: 'opencode-go',
        label: 'OpenCode Go',
        baseUrl: 'https://opencode.ai/zen/go/v1',
        api: 'openai-completions',
        authHeader: true,
        compat: {},
        models: [{ id: 'iceman-contributor-free', name: 'iceman-contributor-free' }],
        apiKeyCipher: s.secretBox.seal('sk-test-123456'),
        createdBy: s.user.id,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    writeTopModels(s.db, teamId, [
      { provider: 'opencode-go', modelId: 'iceman-contributor-free', thinkingLevel: null },
    ]);

    const macMiniId = 'mach_macmini_remote';
    const rawToken = 'tok_macmini_1234567890abcdef';
    s.db
      .insert(machine)
      .values({
        id: macMiniId,
        teamId,
        name: 'Ians-Mac-mini.local',
        kind: 'remote',
        tokenHash: createHash('sha256').update(rawToken).digest('hex'),
        online: true,
        capabilities: {
          osPlatform: 'darwin',
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        },
        lastSeenAt: now,
      })
      .run();

    const capturedFrames: MachineStreamEvent[] = [];
    const detach = s.ctx.machineHub.subscribeMachine(teamId, macMiniId, (ev) => {
      capturedFrames.push(ev);
    });
    disposers.push(detach);

    const dispatchDeps = {
      ...oarWorkerDispatchOf(s.ctx),
      dataDir: '/home/xmon/.cairn-server/server',
    };

    const result = await dispatchOarWorker(dispatchDeps, {
      prompt: 'Check remote runner env isolation',
      cwd: '/Users/ian/Code/mini-proj',
      machineId: macMiniId,
      runtime: 'pi',
    });
    expect(result.workerSessionId).toBeTruthy();

    const workerFrame = capturedFrames.find((f) => f.type === 'oar.worker');
    expect(workerFrame).toBeDefined();
    const env = (workerFrame as { env?: Record<string, string> } | undefined)?.env ?? {};
    expect(env.PI_CODING_AGENT_DIR).toBeUndefined();
    expect(env.OAR_PI_AGENT_DIR).toBeUndefined();
    for (const [k, v] of Object.entries(env)) {
      expect(v, `env.${k} leaked server path`).not.toContain('/home/xmon/.cairn-server');
      expect(v, `env.${k} leaked server home`).not.toContain(serverHome);
    }
  });

  it('rejects dispatch before sending when target runner free disk is below 5120 MB floor, and auto-skips low-disk runners', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 's178-diskcap-'));
    dirs.push(tmp);
    const s = bootServer({ homeDir: tmp });
    disposers.push(() => s.dispose());
    const teamId = s.team.id;
    const now = nowMs();

    const lowDiskId = 'mach_s178_low_disk';
    const healthyId = 'mach_s178_healthy_disk';
    s.db
      .insert(machine)
      .values([
        {
          id: lowDiskId,
          teamId,
          name: 'tw-dev',
          kind: 'local',
          tokenHash: createHash('sha256').update('tok_low_1234567890').digest('hex'),
          online: true,
          capabilities: {
            mcpServers: [],
            skills: [],
            workspaceDisk: {
              freeMb: 5104,
              floorMb: 5120,
              blocked: true,
              reclaimed: 0,
              location: { volume: 'D:', totalMb: 500_000, path: 'D:\\Cairn\\workspaces' },
            },
            runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          },
          lastSeenAt: now,
        },
        {
          id: healthyId,
          teamId,
          name: 'Ians-Mac-mini.local',
          kind: 'remote',
          tokenHash: createHash('sha256').update('tok_ok_1234567890').digest('hex'),
          online: true,
          capabilities: {
            mcpServers: [],
            skills: [],
            workspaceDisk: { freeMb: 24_576, floorMb: 5120, blocked: false, reclaimed: 0 },
            runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          },
          lastSeenAt: now,
        },
      ])
      .run();

    const detachLow = s.ctx.machineHub.subscribeMachine(teamId, lowDiskId, () => {});
    const detachHealthy = s.ctx.machineHub.subscribeMachine(teamId, healthyId, () => {});
    disposers.push(detachLow, detachHealthy);

    const dispatchDeps = oarWorkerDispatchOf(s.ctx);
    await expect(
      dispatchOarWorker(dispatchDeps, {
        prompt: 'Check low disk refusal',
        cwd: '/tmp/proj',
        machineId: lowDiskId,
        runtime: 'pi',
      }),
    ).rejects.toMatchObject({
      status: 409,
      reason: 'runner_disk_low',
      message: expect.stringContaining('tw-dev 的 D: 只剩 5.0 GB'),
    });

    const autoResult = await dispatchOarWorker(dispatchDeps, {
      prompt: 'Auto route away from low disk runner',
      cwd: '/tmp/proj',
      runtime: 'pi',
    });
    expect(autoResult.machineId).toBe(healthyId);
  });

  it('protocol schemas reject PI_CODING_AGENT_DIR and OAR_PI_AGENT_DIR in remote dispatch/credential payloads', () => {
    const badWorker = machineOarWorkerEventSchema.safeParse({
      type: 'oar.worker',
      sessionId: 'sess_1',
      runEpoch: 1,
      runtime: 'pi',
      cwd: '/Users/ian/proj',
      prompt: 'hi',
      env: { PI_CODING_AGENT_DIR: '/home/xmon/.cairn-server/server/pi-agent' },
    });
    expect(badWorker.success).toBe(false);

    const badCred = machineOarWorkerCredentialResponseSchema.safeParse({
      env: { OAR_PI_AGENT_DIR: '/home/xmon/.cairn-server/server/pi-agent' },
    });
    expect(badCred.success).toBe(false);
  });
});
