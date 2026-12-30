import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ACP_AUTO_DETECT_PRESETS,
  DOUBAO_ACP_AGENT_ID,
  parseStoredCapabilities,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import {
  chiefMessage,
  machine as machineTable,
  session as sessionTable,
  todo as todoTable,
} from '../../apps/server/src/db/schema.js';
import { nowMs } from '../../apps/server/src/lib/ids.js';
import { findTeamProjectByIdOrName } from '../../apps/server/src/services/coordinator/oar-coordinator-mcp-validation.js';
import {
  type CoordinatorRuntimeRegistry,
  createCoordinatorRuntimeRegistry,
} from '../../apps/server/src/services/coordinator/oar-coordinator-runtime.js';
import { oarStreamStoreOf } from '../../apps/server/src/services/oar/oar-worker-dispatch-context.js';
import { seedRoute, type TestServer } from '../../apps/server/test/helpers.js';
import {
  type AcpPermissionPolicy,
  type AcpRuntimeSession,
  type AcpSessionOpenOptions,
  AcpSessionRuntime,
  type AcpStreamRecordPart,
  createAcpOarRuntime,
  createHomeAcpRuntime,
  type HomeAcpRuntime,
} from '../../packages/oar-runtime/src/index.js';
import type { PriorMessage } from '../suites/coordinator/schema.js';
import { isDoubaoModelSpec, resolveDoubaoBin, resolveDoubaoEffort } from './cli-model.js';
import { acquireEvalSlot } from './eval-slot.js';

export type EvalAcpRuntime = Pick<AcpSessionRuntime, 'openSession'>;

export interface EvalAcpRuntimeOptions {
  readonly acpHomeDir?: string;
  readonly bin?: string;
  readonly permissionPolicy?: AcpPermissionPolicy;
  readonly autoDetect?: boolean;
}

export function normalizeDoubaoAcpModelId(modelSpec: string): string {
  return isDoubaoModelSpec(modelSpec) ? modelSpec.slice('doubao/'.length) : modelSpec.trim();
}

export function buildEvalDoubaoAcpAgentConfig(bin = resolveDoubaoBin()) {
  const preset = ACP_AUTO_DETECT_PRESETS.find((entry) => entry.id === DOUBAO_ACP_AGENT_ID);
  return {
    id: DOUBAO_ACP_AGENT_ID,
    name: preset?.name ?? 'Doubao',
    command: bin,
    args: [...(preset?.args ?? ['acp', 'serve'])],
  };
}

export function createEvalAcpRuntime(opts: EvalAcpRuntimeOptions = {}): HomeAcpRuntime {
  if (opts.acpHomeDir !== undefined && opts.bin === undefined) {
    return createHomeAcpRuntime(opts.acpHomeDir, {
      autoDetect: opts.autoDetect ?? true,
    });
  }
  return new AcpSessionRuntime({
    agents: [buildEvalDoubaoAcpAgentConfig(opts.bin)],
    permissionPolicy: opts.permissionPolicy ?? 'allow_once',
  });
}

function extractAcpErrorText(payload: Record<string, unknown>): string | undefined {
  if (typeof payload.error === 'string' && payload.error.trim() !== '') return payload.error;
  if (typeof payload.spawnError === 'string' && payload.spawnError.trim() !== '') {
    return payload.spawnError;
  }
  if (typeof payload.message === 'string' && payload.message.trim() !== '') return payload.message;
  return undefined;
}

export async function runEvalAcpScratchPrompt(opts: {
  readonly modelSpec: string;
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly cwd?: string;
  readonly acpHomeDir?: string;
  readonly timeoutMs?: number;
  readonly acpRuntime?: EvalAcpRuntime;
  readonly acquireSlot?: boolean;
}): Promise<{ readonly text: string; readonly modelId: string }> {
  const modelId = normalizeDoubaoAcpModelId(opts.modelSpec);
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const fullPrompt = opts.systemPrompt ? `${opts.systemPrompt}\n\n${opts.prompt}` : opts.prompt;
  const needsScratchRoot = opts.acpHomeDir === undefined || opts.cwd === undefined;
  const scratchRoot = needsScratchRoot ? mkdtempSync(join(tmpdir(), 'cairn-acp-scratch-')) : null;
  const acpHomeDir = opts.acpHomeDir ?? join(scratchRoot ?? tmpdir(), 'acp-home');
  const cwd = opts.cwd ?? join(scratchRoot ?? tmpdir(), 'workspace');
  mkdirSync(acpHomeDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  const runtime: EvalAcpRuntime = opts.acpRuntime ?? createEvalAcpRuntime({ acpHomeDir });
  const shouldAcquireSlot = opts.acquireSlot ?? opts.acpRuntime === undefined;
  let slotLease: Awaited<ReturnType<typeof acquireEvalSlot>> | undefined;
  let session: AcpRuntimeSession | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  try {
    if (shouldAcquireSlot) {
      slotLease = await acquireEvalSlot({ label: 'eval', weight: 2 });
    }
    const records: AcpStreamRecordPart[] = [];
    const env: Record<string, string> = {
      CAIRN_HOME: acpHomeDir,
      DOUBAO_CLI_NO_UPDATE_CHECK: '1',
      ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
    };
    const openOptions: AcpSessionOpenOptions = {
      agentId: DOUBAO_ACP_AGENT_ID,
      cwd,
      model: modelId,
      env,
      permissionPolicy: 'allow_once',
      events: {
        onRecord: (part) => {
          records.push(part);
        },
      },
    };
    session = await runtime.openSession(openOptions);
    const activeSession = session;
    const turnResult = await Promise.race([
      activeSession.prompt(fullPrompt),
      new Promise<null>((resolvePromise) => {
        timer = setTimeout(() => {
          timedOut = true;
          void activeSession.abort().catch(() => {});
          resolvePromise(null);
        }, timeoutMs);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (timedOut) {
      throw new Error(`doubao ACP scratch session timed out after ${timeoutMs}ms`);
    }
    const textChunks: string[] = [];
    let errorDetail: string | undefined;
    for (const rec of records) {
      const payload =
        rec.payload !== null && typeof rec.payload === 'object' && !Array.isArray(rec.payload)
          ? (rec.payload as Record<string, unknown>)
          : {};
      if (rec.kind === 'assistant' && typeof payload.text === 'string') {
        textChunks.push(payload.text);
      } else if (rec.kind === 'error') {
        const msg = extractAcpErrorText(payload);
        if (msg !== undefined) errorDetail = msg;
      }
    }
    if (turnResult !== null && turnResult.status === 'failed') {
      throw new Error(turnResult.error ?? errorDetail ?? 'doubao ACP scratch session failed');
    }
    if (errorDetail !== undefined && textChunks.length === 0) {
      throw new Error(errorDetail);
    }
    return {
      text: textChunks.join('').trim(),
      modelId,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (session !== undefined) {
      await session.dispose().catch(() => {});
    }
    await slotLease?.release();
    if (scratchRoot !== null) {
      rmSync(scratchRoot, { recursive: true, force: true });
    }
  }
}

function ensureSeededMachinesDoubaoReady(s: TestServer, modelId: string): void {
  const seededMachines = s.db
    .select()
    .from(machineTable)
    .where(and(eq(machineTable.teamId, s.team.id), isNull(machineTable.retiredAt)))
    .all();
  for (const host of seededMachines) {
    const caps = (parseStoredCapabilities(host.capabilities) ?? {
      mcpServers: [],
      skills: [],
    }) as Record<string, unknown>;
    const existingAccounts =
      caps.accounts && typeof caps.accounts === 'object'
        ? (caps.accounts as Record<string, unknown>)
        : {};
    const existingAcp =
      caps.acp && typeof caps.acp === 'object' ? (caps.acp as Record<string, unknown>) : {};
    const existingAgents = Array.isArray(existingAcp.agents)
      ? (existingAcp.agents as Array<{ id?: string; models?: unknown[] }>)
      : [];
    const nextAgents = [
      ...existingAgents.filter((a) => a.id !== DOUBAO_ACP_AGENT_ID),
      {
        id: DOUBAO_ACP_AGENT_ID,
        name: 'Doubao',
        status: 'available',
        models: [
          {
            id: modelId,
            name: modelId,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'high',
          },
        ],
      },
    ];
    s.db
      .update(machineTable)
      .set({
        capabilities: {
          ...caps,
          accounts: {
            ...existingAccounts,
            doubao: {
              activeAccountId: 'host',
              accounts: [
                {
                  id: 'host',
                  label: 'Host',
                  isHost: true,
                  signedIn: true,
                  needsSignIn: false,
                },
              ],
            },
          },
          acp: {
            ...existingAcp,
            agents: nextAgents,
          },
        } as unknown as typeof host.capabilities,
      })
      .where(eq(machineTable.id, host.id))
      .run();
  }
}

export function seedDoubaoAcpCoordinatorRoute(
  s: TestServer,
  modelSpec: string,
  opts: {
    readonly acpHomeDir: string;
    readonly serverDataDir?: string;
    readonly effort?: string;
    readonly acpRuntime?: HomeAcpRuntime;
  },
): {
  readonly modelId: string;
  readonly effort: string | undefined;
  readonly acpHomeDir: string;
  readonly acpRuntime: HomeAcpRuntime;
  readonly oarRegistry: CoordinatorRuntimeRegistry;
} {
  const serverDataDir = opts.serverDataDir ?? s.dataDir;
  if (resolve(opts.acpHomeDir) === resolve(serverDataDir)) {
    throw new Error('acpHomeDir must be separate from serverDataDir');
  }
  const modelId = normalizeDoubaoAcpModelId(modelSpec);
  const effort = resolveDoubaoEffort(opts.effort);
  ensureSeededMachinesDoubaoReady(s, modelId);
  seedRoute(s, 'coordinator', {
    provider: `acp:${DOUBAO_ACP_AGENT_ID}`,
    modelId,
    ...(effort !== undefined ? { thinkingLevel: effort } : {}),
  });
  const acpRuntime = opts.acpRuntime ?? createEvalAcpRuntime({ acpHomeDir: opts.acpHomeDir });
  return {
    modelId,
    effort,
    acpHomeDir: opts.acpHomeDir,
    acpRuntime,
    oarRegistry: createCoordinatorRuntimeRegistry({
      overrides: {
        acp: createAcpOarRuntime(acpRuntime),
      },
    }),
  };
}

export function seedPriorMessagesForColdStart(
  s: TestServer,
  threadId: string,
  prior: readonly PriorMessage[],
): string[] {
  const insertedIds: string[] = [];
  let ts = nowMs() - Math.max(10_000, prior.length * 1_000);
  const insert = (role: 'user' | 'assistant', content: unknown) => {
    const id = `seed-hist-${insertedIds.length + 1}-${ts}`;
    ts += 100;
    s.db
      .insert(chiefMessage)
      .values({
        id,
        threadId,
        role,
        content: content as string,
        createdAt: ts,
      })
      .run();
    insertedIds.push(id);
  };
  for (const entry of prior) {
    if ('filler' in entry) {
      for (let i = 0; i < entry.filler.exchanges; i += 1) {
        insert('user', `闲聊 ${i + 1}：随口问一句，今天有什么要留意的吗？`);
        insert('assistant', [{ type: 'text', text: '没有特别要留意的。' }]);
      }
    } else if ('toolCall' in entry) {
      let result: string = 'ok';
      if (entry.toolCall.name === 'dispatch_task') {
        const args = entry.toolCall.arguments;
        const title =
          typeof args.title === 'string' && args.title.trim().length > 0
            ? args.title.trim()
            : typeof args.prompt === 'string' && args.prompt.trim().length > 0
              ? args.prompt.trim().slice(0, 80)
              : `Seeded task ${insertedIds.length + 1}`;
        const spec =
          typeof args.prompt === 'string' && args.prompt.trim().length > 0
            ? args.prompt.trim()
            : title;
        const rawProject =
          typeof args.projectId === 'string'
            ? args.projectId
            : typeof args.project === 'string'
              ? args.project
              : undefined;
        const projectId =
          rawProject !== undefined
            ? (findTeamProjectByIdOrName(s.db, s.team.id, rawProject)?.id ?? null)
            : null;
        const onlineMachine = s.db
          .select({ id: machineTable.id })
          .from(machineTable)
          .where(and(eq(machineTable.teamId, s.team.id), eq(machineTable.online, true)))
          .get();
        const sessionId = `seed-sess-${insertedIds.length + 1}-${ts}`;
        const todoId = `seed-todo-${insertedIds.length + 1}-${ts}`;
        s.db
          .insert(sessionTable)
          .values({
            id: sessionId,
            teamId: s.team.id,
            kind: 'worker',
            runtime: 'pi',
            machineId: onlineMachine?.id ?? null,
            projectId,
            parentChiefThreadId: threadId,
            status: 'active',
            runEpoch: 1,
            nextGlobalSeq: 1,
            epochCursors: {},
            checkpointEveryRecords: 50,
            sharedWrite: false,
            dispatchLossCount: 0,
            createdAt: ts,
            updatedAt: ts,
          })
          .run();
        oarStreamStoreOf(s.ctx).appendServerOwnedSync({
          sessionId,
          runEpoch: 1,
          records: [{ oarSeq: 0, at: ts, kind: 'user', payload: { text: spec } }],
        });
        s.db
          .insert(todoTable)
          .values({
            id: todoId,
            teamId: s.team.id,
            projectId,
            title,
            spec,
            phase: 'building',
            phaseAt: ts,
            seqNum: 500 + insertedIds.length + 1,
            latestBuildId: sessionId,
            ownerId: s.user.id,
          })
          .run();
        result = JSON.stringify({
          todoId,
          workerSessionId: sessionId,
          title,
          link: `/todos/${todoId}`,
        });
      }
      insert('assistant', {
        kind: 'toolcall',
        call: {
          id: `seed-tc-${insertedIds.length + 1}`,
          name: entry.toolCall.name,
          arguments: entry.toolCall.arguments,
          result,
        },
      });
    } else if (entry.role === 'user') {
      insert('user', entry.text);
    } else {
      insert('assistant', [{ type: 'text', text: entry.text }]);
    }
  }
  return insertedIds;
}
