import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AvailableInstallation,
  accountDirFor,
  type ControlOutcome,
  type RawEvent,
  type Runtime,
  type Session,
  type SessionOptions,
  UnsupportedOptionError,
} from '@cairn/oar-runtime';
import { WORKSPACE_MARKERS } from '@cairn/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatTopModelsPromptSection,
  readTopModels,
  writeTopModels,
} from '../src/accounts/providers/top-models.js';
import { getTopModelsOrganizeJob } from '../src/accounts/providers/top-models-organize-jobs.js';
import { runTopModelsAutoOrganizeTick } from '../src/accounts/providers/top-models-organize-scheduler.js';
import { organizeTeamTopModels } from '../src/accounts/providers/top-models-organizer.js';
import type { Db } from '../src/db/client.js';
import { machine, project, routingRule } from '../src/db/schema.js';
import { writeMemoryDocumentAtomic } from '../src/memory/memory-files.js';
import {
  type CoordinatorHarnessRuntime,
  createCoordinatorRuntimeRegistry,
} from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { buildOarAppendSystemPrompt } from '../src/services/oar/oar-control-plane-hooks.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  while (disposables.length > 0) disposables.pop()?.();
});

async function waitForOrganizeSettled(db: Db, teamId: string) {
  return vi.waitFor(() => {
    const job = getTopModelsOrganizeJob(db, teamId);
    expect(job).not.toBeNull();
    expect(job?.status).not.toBe('running');
    return job;
  });
}

const PAGE = { 'sec-fetch-site': 'same-origin' } as const;

function makeServerWithSubscriptions() {
  const dataDir = mkdtempSync(join(tmpdir(), 'cairn-organize-'));
  const s = bootServer({ dataDir });
  disposables.push(() => {
    s.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const now = Date.now();
  const resetsAt = new Date(now + 2 * 3600_000).toISOString();

  s.db.delete(routingRule).run();
  s.db
    .insert(routingRule)
    .values({
      id: 'rule-coord-org',
      teamId: s.team.id,
      use: 'coordinator',
      provider: 'antigravity',
      modelId: 'gemini-pro-orchestrator-neon',
      thinkingLevel: null,
      createdAt: now,
      updatedAt: now,
    } as never)
    .run();

  s.db
    .insert(machine)
    .values({
      id: 'mach-org',
      teamId: s.team.id,
      name: 'Mac Studio',
      kind: 'local' as const,
      tokenHash: 'hash-org',
      online: true,
      acceptsAutoDispatch: true,
      capabilities: {
        mcpServers: [],
        skills: [],
        runnerProtocolVersion: 6,
        runtimes: [
          {
            runtime: 'antigravity',
            installState: 'available',
            version: '1.0.0',
            installable: true,
            authState: 'logged_in',
            models: [
              { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', default: true },
              { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
              { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
            ],
            probedAt: now,
          },
        ],
        antigravity: {
          installed: true,
          version: '1.0.0',
          authenticated: true,
          models: [
            { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', default: true },
            { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
            { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
          ],
        },
        acp: {
          agents: [
            {
              id: 'doubao',
              name: '豆包',
              status: 'available',
              source: 'auto',
              models: [
                { id: 'person-kimi-k3-2-flash', name: 'Kimi K3.2 Flash' },
                { id: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1' },
              ],
            },
          ],
        },
        accounts: {
          antigravity: {
            activeAccountId: 'ag-1',
            accounts: [
              {
                id: 'ag-1',
                label: 'Pro',
                state: 'signed-in',
                paused: false,
                usage: {
                  updatedAt: now,
                  windows: [
                    {
                      name: 'Gemini 5h',
                      id: 'gemini-5h',
                      usedPercent: 20,
                      resetsAt,
                      scope: { kind: 'models', name: 'Gemini models' },
                    },
                    {
                      name: 'Claude 5h',
                      id: '3p-5h',
                      usedPercent: 92,
                      resetsAt,
                      scope: { kind: 'models', name: 'Claude and GPT models' },
                    },
                  ],
                },
              },
            ],
          },
          doubao: {
            activeAccountId: 'db-1',
            accounts: [
              {
                id: 'db-1',
                label: '豆包',
                state: 'signed-in',
                paused: false,
                usage: {
                  updatedAt: now,
                  windows: [
                    {
                      name: '5h',
                      id: '5h',
                      usedPercent: 25,
                      resetsAt,
                      scope: { kind: 'account' },
                    },
                  ],
                },
              },
            ],
          },
        },
      } as never,
      createdAt: now,
      updatedAt: now,
    } as never)
    .run();

  s.db
    .insert(project)
    .values([
      {
        id: 'proj-ops',
        teamId: s.team.id,
        name: '市场周报与研究',
        createdAt: now,
        updatedAt: now,
      } as never,
      {
        id: 'proj-old',
        teamId: s.team.id,
        name: '已归档老项目',
        archivedAt: now,
        createdAt: now,
        updatedAt: now,
      } as never,
    ])
    .run();

  writeMemoryDocumentAtomic(
    { db: s.db, dataDir },
    {
      scope: { teamId: s.team.id, projectId: null },
      relPath: WORKSPACE_MARKERS.memoryIndex,
      content: '# User habits\n平时主要写方案、整理长文档和做跨部门沟通，偶尔排查脚本问题。',
      actor: 'owner',
    },
  );

  return { s, dataDir, now };
}

function callOrganize(
  s: TestServer,
  body: unknown = { locale: 'zh-CN' },
  headers: Record<string, string> = PAGE,
) {
  return s.app.request(`/api/teams/${s.team.id}/top-models/organize`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

describe('AI top-models organizer and role-note routing', () => {
  it('passes real catalog, quota health, memory, and unarchived projects, filters hallucinations, and preserves manual notes', async () => {
    const { s, dataDir, now } = makeServerWithSubscriptions();
    writeTopModels(s.db, s.team.id, [
      {
        provider: 'antigravity',
        modelId: 'gemini-pro-orchestrator-neon',
        thinkingLevel: null,
        roleNote: '手写锁定：重大事项先让它规划',
        roleNoteSource: 'manual',
      },
      {
        provider: 'acp:doubao',
        modelId: 'person-deepseek-v4-1-flash-261017',
        thinkingLevel: 'medium',
        roleNote: '旧自动备注',
        roleNoteSource: 'auto',
      },
    ]);

    let capturedPrompt = '';
    const oarOneShot = vi.fn(
      async (req: { prompt: string; purpose: string; timeoutMs?: number }) => {
        capturedPrompt = req.prompt;
        expect(req.purpose).toBe('organize-top-models');
        expect(req.timeoutMs).toBe(60_000);
        return {
          text: JSON.stringify({
            models: [
              {
                provider: 'antigravity',
                modelId: 'gemini-pro-orchestrator-neon',
                roleNote: '尝试覆盖手写备注',
              },
              {
                provider: 'fake-provider',
                modelId: 'hallucinated-99',
                roleNote: '幻觉模型应被过滤',
              },
              {
                provider: 'acp:doubao',
                modelId: 'person-kimi-k3-2-flash',
                roleNote: '长文档阅读、周报撰写与资料归纳',
              },
              {
                provider: 'acp:doubao',
                modelId: 'person-deepseek-v4-1-flash-261017',
                roleNote: '复杂分析与偶发脚本排查',
              },
              {
                provider: 'antigravity',
                modelId: 'gemini-3.8-flash',
                roleNote: '快速润色、轻量问答与沟通草稿',
              },
              {
                provider: 'antigravity',
                modelId: 'claude-sonnet-5-5',
                roleNote: '备选深度推理',
              },
            ],
          }),
        };
      },
    );

    const result = await organizeTeamTopModels(
      { db: s.db, box: s.secretBox, dataDir, oarOneShot, now: () => now },
      { teamId: s.team.id, locale: 'zh-CN' },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(capturedPrompt).toContain('Do NOT assume the user is only a programmer');
    expect(capturedPrompt).toContain('平时主要写方案、整理长文档和做跨部门沟通');
    expect(capturedPrompt).toContain('市场周报与研究');
    expect(capturedPrompt).not.toContain('已归档老项目');
    expect(capturedPrompt).toMatch(/claude-sonnet-5-5.*quota="low"/);
    expect(capturedPrompt).toMatch(/gemini-3\.8-flash.*quota="healthy"/);

    expect(result.previousModels).toHaveLength(2);
    expect(result.models.map((m) => m.modelId)).toEqual([
      'gemini-pro-orchestrator-neon',
      'person-kimi-k3-2-flash',
      'person-deepseek-v4-1-flash-261017',
      'gemini-3.8-flash',
      'claude-sonnet-5-5',
    ]);
    expect(result.models[0]).toMatchObject({
      roleNote: '手写锁定：重大事项先让它规划',
      roleNoteSource: 'manual',
    });
    expect(result.models[2]).toMatchObject({
      thinkingLevel: 'medium',
      roleNote: '复杂分析与偶发脚本排查',
      roleNoteSource: 'auto',
    });
  });

  it('keeps existing favorites untouched when AI fails or returns unreadable JSON', async () => {
    const { s, dataDir, now } = makeServerWithSubscriptions();
    writeTopModels(s.db, s.team.id, [
      {
        provider: 'antigravity',
        modelId: 'gemini-pro-orchestrator-neon',
        thinkingLevel: null,
        roleNote: '保留原样',
        roleNoteSource: 'manual',
      },
    ]);

    const badJson = await organizeTeamTopModels(
      {
        db: s.db,
        box: s.secretBox,
        dataDir,
        oarOneShot: async () => ({ text: 'not json at all' }),
        now: () => now,
      },
      { teamId: s.team.id, locale: 'zh-CN' },
    );
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) expect(badJson.status).toBe(422);
    expect(readTopModels(s.db, s.team.id).models).toEqual([
      {
        provider: 'antigravity',
        modelId: 'gemini-pro-orchestrator-neon',
        thinkingLevel: null,
        roleNote: '保留原样',
        roleNoteSource: 'manual',
      },
    ]);

    const failed = await organizeTeamTopModels(
      {
        db: s.db,
        box: s.secretBox,
        dataDir,
        oarOneShot: async () => {
          throw new Error('upstream timeout');
        },
        now: () => now,
      },
      { teamId: s.team.id, locale: 'zh-CN' },
    );
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.status).toBe(503);
    expect(readTopModels(s.db, s.team.id).models).toHaveLength(1);
  });

  it('enforces 403 same-origin, 409 stale updatedAt, and 400 when no runnable models exist on POST /top-models/organize', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());

    const forbidden = await callOrganize(s, { locale: 'zh-CN' }, {});
    expect(forbidden.status).toBe(403);

    const written = writeTopModels(s.db, s.team.id, []);
    const stale = await callOrganize(s, {
      locale: 'zh-CN',
      updatedAt: (written.updatedAt ?? 1) - 1,
    });
    expect(stale.status).toBe(409);

    const empty = await callOrganize(s, { locale: 'zh-CN', updatedAt: written.updatedAt });
    expect(empty.status).toBe(400);
  });

  it('returns 202 Accepted asynchronously, deduplicates single-flight calls, broadcasts SSE, and preserves concurrent manual edits', async () => {
    const { s } = makeServerWithSubscriptions();
    const events: Array<{ type: string; status?: string; jobId?: string }> = [];
    const origPublish = s.ctx.hub.publish.bind(s.ctx.hub);
    s.ctx.hub.publish = ((teamId: string, make: () => Record<string, unknown>) => {
      const ev = make();
      if (ev.type === 'top_models.organize') {
        events.push(ev as { type: string; status?: string; jobId?: string });
      }
      return origPublish(teamId, () => ev as never);
    }) as typeof s.ctx.hub.publish;

    let releaseOneShot!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseOneShot = resolve;
    });
    const runOneShot = vi.fn(async () => {
      await gate;
      return {
        text: '```json\n{"models":[{"provider":"acp:doubao","modelId":"person-kimi-k3-2-flash","roleNote":"阅读长文档并总结要点"}]}\n```',
      };
    });
    s.ctx.oarCoordinatorSupervisor = { runOneShot } as never;

    const firstRes = await callOrganize(s, { locale: 'zh-CN' });
    expect(firstRes.status).toBe(202);
    const firstJob = (await firstRes.json()) as { jobId: string; status: string; trigger: string };
    expect(firstJob.status).toBe('running');
    expect(firstJob.trigger).toBe('manual');

    // Concurrent click reuses the running single-flight job without calling LLM again.
    const secondRes = await callOrganize(s, { locale: 'zh-CN' });
    expect(secondRes.status).toBe(202);
    const secondJob = (await secondRes.json()) as { jobId: string; status: string };
    expect(secondJob.jobId).toBe(firstJob.jobId);

    // User adds a manual note while background organize is still in flight.
    writeTopModels(s.db, s.team.id, [
      {
        provider: 'antigravity',
        modelId: 'gemini-pro-orchestrator-neon',
        thinkingLevel: null,
        roleNote: '运行中手写的新备注',
        roleNoteSource: 'manual',
      },
    ]);

    releaseOneShot();
    const settled = await waitForOrganizeSettled(s.db, s.team.id);
    expect(settled?.status).toBe('completed');
    expect(runOneShot).toHaveBeenCalledTimes(1);

    const statusRes = await s.app.request(`/api/teams/${s.team.id}/top-models/organize/status`);
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      job: {
        jobId: string;
        status: string;
        models: Array<{
          provider: string;
          modelId: string;
          roleNote?: string;
          roleNoteSource?: string;
        }>;
        previousModels: Array<{ modelId: string; roleNote?: string }>;
        updatedAt: number;
      };
    };
    expect(statusBody.job.jobId).toBe(firstJob.jobId);
    expect(statusBody.job.status).toBe('completed');
    expect(statusBody.job.models).toContainEqual({
      provider: 'acp:doubao',
      modelId: 'person-kimi-k3-2-flash',
      thinkingLevel: null,
      roleNote: '阅读长文档并总结要点',
      roleNoteSource: 'auto',
    });
    expect(statusBody.job.models).toContainEqual({
      provider: 'antigravity',
      modelId: 'gemini-pro-orchestrator-neon',
      thinkingLevel: null,
      roleNote: '运行中手写的新备注',
      roleNoteSource: 'manual',
    });
    expect(statusBody.job.previousModels[0]?.roleNote).toBe('运行中手写的新备注');
    expect(typeof statusBody.job.updatedAt).toBe('number');
    expect(events.map((e) => e.status)).toEqual(['running', 'completed']);
  });

  it('keeps periodic auto-organize off by default, toggles via PATCH settings, and skips unchanged fingerprints', async () => {
    const { s, dataDir, now } = makeServerWithSubscriptions();
    const initial = readTopModels(s.db, s.team.id);
    expect(initial.autoOrganize).toBe(false);
    expect('lastInputFingerprint' in initial).toBe(false);

    const runOneShot = vi.fn(async () => ({
      text: JSON.stringify({
        models: [
          {
            provider: 'antigravity',
            modelId: 'gemini-pro-orchestrator-neon',
            roleNote: '日常通用首选',
          },
        ],
      }),
    }));

    // Default off -> scheduler triggers nothing.
    expect(
      runTopModelsAutoOrganizeTick({
        db: s.db,
        box: s.secretBox,
        dataDir,
        oarOneShot: runOneShot,
        now: () => now,
      }),
    ).toEqual([]);
    expect(runOneShot).toHaveBeenCalledTimes(0);

    // Enable via PATCH /top-models/settings.
    const patchRes = await s.app.request(`/api/teams/${s.team.id}/top-models/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', ...PAGE },
      body: JSON.stringify({ autoOrganize: true }),
    });
    expect(patchRes.status).toBe(200);
    expect(readTopModels(s.db, s.team.id).autoOrganize).toBe(true);

    // First enabled tick runs and stores fingerprint.
    const firstTick = runTopModelsAutoOrganizeTick({
      db: s.db,
      box: s.secretBox,
      dataDir,
      oarOneShot: runOneShot,
      now: () => now + 8 * 24 * 3600_000,
    });
    expect(firstTick).toEqual([s.team.id]);
    await waitForOrganizeSettled(s.db, s.team.id);
    expect(runOneShot).toHaveBeenCalledTimes(1);

    // Later tick after interval with identical inputs skips LLM (0 extra calls).
    const skippedTick = runTopModelsAutoOrganizeTick({
      db: s.db,
      box: s.secretBox,
      dataDir,
      oarOneShot: runOneShot,
      now: () => now + 20 * 24 * 3600_000,
    });
    expect(skippedTick).toEqual([]);
    expect(runOneShot).toHaveBeenCalledTimes(1);

    // Adding a new unarchived project changes the fingerprint -> triggers again.
    s.db
      .insert(project)
      .values({
        id: 'proj-new-signal',
        teamId: s.team.id,
        name: '新季度产品发布会',
        createdAt: now,
        updatedAt: now,
      } as never)
      .run();
    const rerunTick = runTopModelsAutoOrganizeTick({
      db: s.db,
      box: s.secretBox,
      dataDir,
      oarOneShot: runOneShot,
      now: () => now + 20 * 24 * 3600_000,
    });
    expect(rerunTick).toEqual([s.team.id]);
    await waitForOrganizeSettled(s.db, s.team.id);
    expect(runOneShot).toHaveBeenCalledTimes(2);
  });

  it('exposes role-note matching guidance and injects worker role metadata into OAR appendSystemPrompt', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    writeTopModels(s.db, s.team.id, [
      {
        provider: 'acp:doubao',
        modelId: 'person-kimi-k3-2-flash',
        thinkingLevel: null,
        roleNote: '长文档与资料调研',
        roleNoteSource: 'auto',
      },
    ]);
    const section = formatTopModelsPromptSection(s.db, s.team.id, { includeRoleMetadata: true });
    expect(section).toContain('Role match:');
    expect(section).toContain('长文档与资料调研');

    const workerPrompt = buildOarAppendSystemPrompt(s.db, {
      teamId: s.team.id,
      agentId: 'worker-1',
      projectId: null,
      helperPolicy: 'inherit',
    });
    expect(workerPrompt.appendSystemPrompt).toContain('长文档与资料调研');
    expect(workerPrompt.appendSystemPrompt).toContain('Role match:');
  });

  it('runStandaloneOarOneShot canonicalizes wire model, passes isolated accountEnv and workspace cwd, and skips exhausted accounts', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'cairn-oneshot-scratch-'));
    const homeDir = join(tmpRoot, 'home');
    const streamsDir = join(tmpRoot, 'streams');
    mkdirSync(accountDirFor(homeDir, 'antigravity', 'ag-iso'), { recursive: true });
    const s = bootServer({ dataDir: join(tmpRoot, 'data') });
    disposables.push(() => {
      s.dispose();
      rmSync(tmpRoot, { recursive: true, force: true });
    });
    const now = Date.now();
    const insertMachineWithAccount = (paused: boolean) => {
      s.db.delete(machine).run();
      s.db
        .insert(machine)
        .values({
          id: 'mach-local-iso',
          teamId: s.team.id,
          name: 'Mac mini Test',
          kind: 'local' as const,
          tokenHash: 'hash-iso',
          online: true,
          acceptsAutoDispatch: true,
          capabilities: {
            mcpServers: [],
            skills: [],
            runnerProtocolVersion: 6,
            accounts: {
              antigravity: {
                activeAccountId: 'ag-iso',
                accounts: [
                  {
                    id: 'ag-iso',
                    label: 'Isolated',
                    state: 'signed-in',
                    paused,
                    usage: {
                      updatedAt: now,
                      windows: paused
                        ? [
                            {
                              name: '5h',
                              id: '5h',
                              usedPercent: 100,
                              resetsAt: new Date(now + 3600_000).toISOString(),
                              scope: { kind: 'account' },
                            },
                          ]
                        : [],
                    },
                  },
                ],
              },
            },
          } as never,
          createdAt: now,
          updatedAt: now,
        } as never)
        .run();
    };

    const capturedOpens: Array<{ runtime: CoordinatorHarnessRuntime; opts: SessionOptions }> = [];
    const baseRegistry = createCoordinatorRuntimeRegistry();
    const fakeRuntime = (runtimeName: CoordinatorHarnessRuntime): Runtime => {
      const base = baseRegistry.get(runtimeName);
      const installation: AvailableInstallation = {
        kind: 'available',
        via: 'executable',
        command: runtimeName,
        version: '1.0.0',
      };
      return {
        ...base,
        async installation() {
          return installation;
        },
        async session(
          _installation: AvailableInstallation,
          opts: SessionOptions,
        ): Promise<Session> {
          capturedOpens.push({ runtime: runtimeName, opts });
          if (
            runtimeName === 'codex' &&
            Array.isArray(opts.disallowedTools) &&
            opts.disallowedTools.length > 0
          ) {
            throw new UnsupportedOptionError(
              'disallowedTools',
              'codex only filters MCP tools qualified as mcp__server__tool',
            );
          }
          let handler: ((record: RawEvent) => void) | undefined;
          const accepted: ControlOutcome = Object.assign(Object.create(null), {
            kind: 'accepted',
          });
          const stub = {
            id: `native-${runtimeName}`,
            nativeSessionId: `native-${runtimeName}`,
            rawEvents: (cb: (record: RawEvent) => void) => {
              handler = cb;
              return () => {};
            },
            prompt: async (): Promise<ControlOutcome> => {
              handler?.({
                kind: 'frame',
                seq: 0,
                receivedAt: Date.now(),
                sessionId: `native-${runtimeName}`,
                agentPath: [],
                body: {
                  type: 'assistant',
                  native: {},
                  events: [
                    { kind: 'text_delta', text: '{"models":[]}' },
                    { kind: 'turn_ended', outcome: { kind: 'completed' } },
                  ],
                },
              });
              return accepted;
            },
            deliver: async (): Promise<ControlOutcome> => accepted,
            abort: async () => {},
            close: async () => {},
            dispose: async () => {},
          };
          return Object.assign(Object.create(null), stub);
        },
      };
    };

    const store = new OarStreamStore({ db: s.db, streamsDir });
    const supervisor = new OarCoordinatorSupervisor({
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: join(tmpRoot, 'attachments'),
      machineHub: s.machineHub,
      box: s.secretBox,
      homeDir,
      registry: createCoordinatorRuntimeRegistry({
        overrides: {
          acp: fakeRuntime('acp'),
          antigravity: fakeRuntime('antigravity'),
          codex: fakeRuntime('codex'),
        },
      }),
    });

    try {
      insertMachineWithAccount(false);
      const agRes = await supervisor.runOneShot({
        teamId: s.team.id,
        purpose: 'organize-top-models',
        runtime: 'antigravity',
        provider: 'antigravity',
        modelId: 'gemini-pro-orchestrator-neon',
        thinkingLevel: null,
        prompt: 'hi',
      });
      expect(agRes?.accountId).toBe('ag-iso');
      expect(capturedOpens[0]?.opts.cwd).toBe(join(streamsDir, 'workspaces', 'oneshot'));
      expect(capturedOpens[0]?.opts.cwd).not.toBe(process.cwd());
      expect(existsSync(String(capturedOpens[0]?.opts.cwd))).toBe(true);
      const envPassed = (capturedOpens[0]?.opts.env ?? {}) as Record<string, string>;
      expect(Object.values(envPassed).some((v) => String(v).includes('ag-iso'))).toBe(true);

      await supervisor.runOneShot({
        teamId: s.team.id,
        purpose: 'organize-top-models',
        runtime: 'acp',
        provider: 'acp:doubao',
        modelId: 'person-kimi-k3-2-flash',
        thinkingLevel: null,
        prompt: 'hi',
      });
      expect(capturedOpens[1]?.opts.model).toBe('doubao/person-kimi-k3-2-flash');

      insertMachineWithAccount(true);
      const exhaustedRes = await supervisor.runOneShot({
        teamId: s.team.id,
        purpose: 'organize-top-models',
        runtime: 'antigravity',
        provider: 'antigravity',
        modelId: 'gemini-pro-orchestrator-neon',
        thinkingLevel: null,
        prompt: 'hi',
      });
      expect(exhaustedRes).toBeNull();
      expect(capturedOpens).toHaveLength(2);

      const codexRes = await supervisor.runOneShot({
        teamId: s.team.id,
        purpose: 'organize-top-models',
        runtime: 'codex',
        provider: 'codex',
        modelId: 'gpt-6.1-sol',
        thinkingLevel: null,
        prompt: 'hi',
      });
      expect(codexRes?.text).toBe('{"models":[]}');
      expect(capturedOpens.length).toBeGreaterThanOrEqual(4);
      expect(capturedOpens[capturedOpens.length - 1]?.opts.disallowedTools).toBeUndefined();
    } finally {
      await supervisor.disposeAll();
    }
  });
});
