import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { chief as chiefTable, chiefThread, machine as machineTable } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { newUuidv7, nowMs } from '../src/lib/ids.js';
import { executeMemoryToolForStep } from '../src/services/memory/memory-corrections.js';
import {
  bootServer,
  insertMachine,
  postProject,
  seedRoute,
  seedTaskModel,
  type TestServer,
} from './helpers.js';
import { rejectingGithubFetch } from './network-guard.js';
import { ownerTodoParams } from './owner-message.js';
import { registerServerFileHooks } from './tmpdir-cleanup-setup.js';

export const AGENT_ID = 'agent-chief-1';
export const AGENT2_ID = 'agent-chief-2';

export interface ChiefHarnessState {
  s: TestServer;
  teamId: string;
  userId: string;
  chiefId: string;
  threadId: string;
  projectId: string;
}
export const H = {} as ChiefHarnessState;

export interface ChiefTestCtx {
  teamId: string;
  userId: string;
  chiefId: string;
  threadId: string;
  chiefAgentId: string | null;
  conversationId: string;
  stepId?: string;
  turnPrompt?: string | null;
  turnScopeProjectId?: string | null;
}

export function ctx(over: Partial<ChiefTestCtx> = {}): ChiefTestCtx {
  return {
    teamId: H.teamId,
    userId: H.userId,
    chiefId: H.chiefId,
    threadId: H.threadId,
    chiefAgentId: AGENT_ID,
    conversationId: H.threadId,
    ...over,
  };
}

export function toolDeps() {
  return {
    db: H.s.db,
    hub: H.s.hub,
    machineHub: H.s.machineHub,
    convHub: H.s.convHub,
    box: H.s.secretBox,
    user: H.s.user,
    reposDir: H.s.reposDir,
    attachmentsDir: H.s.attachmentsDir,
    skillsDir: H.s.skillsDir,
    homeDir: H.s.homeDir,
    dataDir: H.s.dataDir,
    workspacesDir: H.s.workspacesDir,
    githubFetch: H.s.svc.githubFetch,
    oarWorkers: H.s.svc.oarWorkers,
  };
}

export interface WorkerMemoryToolCtx {
  teamId: string;
  agentId: string;
  sourceName: string | null;
  todoId: string;
  projectId: string | null;
  buildId: string;
  attachmentsDir?: string;
  teamScoped?: boolean;
  stepId?: string;
}

export async function executeWorkerMemoryTool(
  db: ChiefHarnessState['s']['db'],
  input: WorkerMemoryToolCtx,
  name: string,
  params: Record<string, unknown>,
): Promise<string> {
  return JSON.stringify(
    executeMemoryToolForStep(
      db,
      {
        agentId: input.agentId,
        teamId: input.teamId,
        projectId: input.projectId,
        teamScoped: input.teamScoped,
        workerScope: true,
        source: input.sourceName,
        sourceTodoId: input.todoId,
        sourceBuildId: input.buildId,
      },
      input.stepId,
      name,
      params,
    ),
  );
}

export async function memoryRelay(
  name: string,
  params: Record<string, unknown>,
  over: Partial<ChiefTestCtx> = {},
): Promise<unknown> {
  const c = ctx(over);
  if (c.chiefAgentId === null) {
    throw new HttpError(409, 'no coordinator routing rule — memory has no store');
  }
  return executeMemoryToolForStep(
    H.s.db,
    {
      agentId: c.chiefAgentId,
      teamId: c.teamId,
      projectId: c.turnScopeProjectId ?? null,
      source: 'Coordinator',
      sourceBuildId: c.conversationId,
    },
    c.stepId,
    name,
    params,
  );
}

export function ownerTodo(words: string, projectId: string = H.projectId) {
  return ownerTodoParams(H.s.db, H.threadId, projectId, words);
}

export function seedMachineReport(
  name: string,
  report: { installed: boolean; hostname: string; models: { id: string; name: string }[] },
): void {
  H.s.db
    .insert(machineTable)
    .values(
      readyMachine({ id: `machine-${name}`, teamId: H.teamId, name, claudeCodeReport: report }),
    )
    .run();
}

const claudeHomes: string[] = [];
export function claudeHome(settingsJson?: string): string {
  const dir = makeTestTempDir('chief-models-');
  claudeHomes.push(dir);
  if (settingsJson !== undefined) {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'settings.json'), settingsJson);
  }
  return dir;
}
registerServerFileHooks({
  afterAll: () => {
    for (const dir of claudeHomes.splice(0)) releaseTestTempDir(dir);
  },
});

export function seedChiefThread(): void {
  const now = nowMs();
  H.s.db
    .insert(chiefTable)
    .values({
      id: H.chiefId,
      userId: H.userId,
      teamId: H.teamId,
      watches: [],
      wakes: [],
      createdAt: now,
    })
    .run();
  H.s.db
    .insert(chiefThread)
    .values({
      id: H.threadId,
      chiefId: H.chiefId,
      userId: H.userId,
      teamId: H.teamId,
      title: '帮 demo 写一份…',
      createdAt: now,
      updatedAt: now,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: now,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
}

export function registerChiefHarness(): void {
  beforeEach(async () => {
    H.s = bootServer({
      githubFetch: async (input, init) => {
        const probe = /^\/repos\/([^/]+\/[^/]+)$/.exec(new URL(String(input)).pathname);
        if (probe === null) return rejectingGithubFetch(input, init);
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({ full_name: probe[1] }),
          text: async () => JSON.stringify({ full_name: probe[1] }),
        };
      },
    });
    H.teamId = H.s.team.id;
    H.userId = H.s.user.id;
    H.chiefId = `chief-${H.userId}-${H.teamId}`;
    H.threadId = `chief-${newUuidv7()}`;
    H.projectId = await postProject(H.s.app, 'demo');
    seedRoute(H.s, 'coordinator', { id: AGENT_ID, provider: 'stub-gw', modelId: 'stub-model' });
    seedTaskModel(H.s, { provider: 'stub-gw', modelId: 'stub-model-2' });
    insertMachine(H.s);
    seedChiefThread();
  });
}
