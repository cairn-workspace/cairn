import { DOUBAO_ACP_AGENT_ID, parseStoredCapabilities } from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { chiefMessage, machine as machineTable } from '../../apps/server/src/db/schema.js';
import { nowMs } from '../../apps/server/src/lib/ids.js';
import {
  type CoordinatorRuntimeRegistry,
  createCoordinatorRuntimeRegistry,
} from '../../apps/server/src/services/coordinator/oar-coordinator-runtime.js';
import { seedRoute, type TestServer } from '../../apps/server/test/helpers.js';
import { createAcpOarRuntime, createHomeAcpRuntime } from '../../packages/oar-runtime/src/index.js';
import type { PriorMessage } from '../suites/coordinator/schema.js';
import { isDoubaoModelSpec, resolveDoubaoEffort } from './cli-model.js';

export function normalizeDoubaoAcpModelId(modelSpec: string): string {
  return isDoubaoModelSpec(modelSpec) ? modelSpec.slice('doubao/'.length) : modelSpec.trim();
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
  opts: { readonly dataDir: string; readonly effort?: string },
): {
  readonly modelId: string;
  readonly effort: string | undefined;
  readonly oarRegistry: CoordinatorRuntimeRegistry;
} {
  const modelId = normalizeDoubaoAcpModelId(modelSpec);
  const effort = resolveDoubaoEffort(opts.effort);
  ensureSeededMachinesDoubaoReady(s, modelId);
  seedRoute(s, 'coordinator', {
    provider: `acp:${DOUBAO_ACP_AGENT_ID}`,
    modelId,
    ...(effort !== undefined ? { thinkingLevel: effort } : {}),
  });
  return {
    modelId,
    effort,
    oarRegistry: createCoordinatorRuntimeRegistry({
      overrides: {
        acp: createAcpOarRuntime(createHomeAcpRuntime(opts.dataDir, { autoDetect: true })),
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
      insert('assistant', {
        kind: 'toolcall',
        call: {
          id: `seed-tc-${insertedIds.length + 1}`,
          name: entry.toolCall.name,
          arguments: entry.toolCall.arguments,
          result: 'ok',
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
