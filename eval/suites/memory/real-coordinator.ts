import { existsSync, mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { toolCallRecordSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { chiefThread } from '../../../apps/server/src/db/schema.js';
import { isStrictNoop } from '../../../apps/server/src/lib/noop.js';
import { setCoordinatorWake } from '../../../apps/server/src/services/coordinator/coordinator-context.js';
import { setCoordinatorSignal } from '../../../apps/server/src/services/coordinator/coordinator-signal.js';
import {
  type Coordinator,
  type CoordinatorLogger,
  startCoordinator,
} from '../../../apps/server/src/services/coordinator/index.js';
import { extractText } from '../../../apps/server/src/services/coordinator/service.js';
import { writeMemoryDocumentAtomic } from '../../../apps/server/src/services/memory/memory-files.js';
import { reconcileMemoryFts } from '../../../apps/server/src/services/memory/memory-index.js';
import { oarStreamStoreOf } from '../../../apps/server/src/services/oar/oar-worker-dispatch-context.js';
import { toolIsErrorFromPayload } from '../../../apps/server/src/services/oar/run-timeline.js';
import {
  toolArgumentsOfPayload,
  toolNameOfPayload,
  toolOutputOfPayload,
} from '../../../apps/server/src/services/oar/run-timeline-shared.js';
import { insertMachine, type TestServer } from '../../../apps/server/test/helpers.js';
import { seedDoubaoAcpCoordinatorRoute } from '../../harness/acp-coordinator.js';
import { startCairnCliDriver } from '../../harness/cairn-cli-driver.js';
import { isClaudeModelSpec, isDoubaoModelSpec } from '../../harness/cli-model.js';
import { acquireEvalSlot } from '../../harness/eval-slot.js';
import { seedBrokeredRoute } from '../../harness/script.js';
import {
  createEvalChainMonitor,
  type EvalChainTraceSummary,
} from '../../harness/trace-invariants.js';
import { bareToolName, startShimBridge } from '../coordinator/runner.js';
import { expandCaseEntriesWithDistractors } from './haystack.js';
import { resolveEvalHttpTargets } from './http-model.js';
import type { MemoryEntrySeed, MemoryEvalCase } from './schema.js';

const SILENT_LOGGER: CoordinatorLogger = { info: () => {}, warn: () => {}, error: () => {} };
const MODEL_TURN_TIMEOUT_MS = 150_000;

interface CoordinatorHookEntry {
  db: TestServer['db'];
  live: Coordinator;
}

const activeCoordinators = new Set<CoordinatorHookEntry>();

function findCoordinatorForThread(tid: string): Coordinator | null {
  for (const entry of activeCoordinators) {
    try {
      const row = entry.db
        .select({ id: chiefThread.id })
        .from(chiefThread)
        .where(eq(chiefThread.id, tid))
        .get();
      if (row) return entry.live;
    } catch {
      // Ignore concurrent teardown on a closing database.
    }
  }
  return null;
}

function syncCoordinatorHooks(): void {
  if (activeCoordinators.size === 0) {
    setCoordinatorWake(() => {});
    setCoordinatorSignal(() => {});
    return;
  }
  setCoordinatorWake((tid) => {
    findCoordinatorForThread(tid)?.wake(tid);
  });
  setCoordinatorSignal((signalled, kind) => {
    const owner = findCoordinatorForThread(signalled);
    if (!owner) return;
    if (kind === 'steer') owner.signalSteer(signalled);
    else owner.signalStop(signalled);
  });
}

export interface ObservedMemoryToolCall {
  name: string;
  arguments: Record<string, unknown>;
  resultPreview?: string;
  isError?: boolean;
}

export interface RealCoordinatorReadResult {
  retrievedIds: string[];
  answer: string;
  toolCalls: ObservedMemoryToolCall[];
  actualModel: string;
  fellBack: boolean;
  wallMs: number;
  chainTrace?: EvalChainTraceSummary;
}

function safeMemoryDocName(id: string, index: number): string {
  const cleaned = id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  return cleaned.length > 0 ? cleaned : `entry_${index}`;
}

function opencodeAvailable(): boolean {
  const explicit = process.env.OPENCODE_BIN;
  if (explicit) return existsSync(explicit);
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(':')) {
    if (dir && existsSync(join(dir, 'opencode'))) return true;
  }
  return false;
}

export function resolveBridgeCandidateModels(
  requestedModel: string | undefined,
  fallbackModel: string | null,
): { models: string[]; fellBackForMissingCli: boolean } {
  const ordered: string[] = [];
  let fellBackForMissingCli = false;
  const hasOpencode = opencodeAvailable();
  const hasHttpTargets = resolveEvalHttpTargets().length > 0;
  const pushUnique = (model: string | null | undefined) => {
    const trimmed = model?.trim();
    if (!trimmed || ordered.includes(trimmed)) return;
    if (
      !isDoubaoModelSpec(trimmed) &&
      !isClaudeModelSpec(trimmed) &&
      !hasOpencode &&
      !hasHttpTargets
    ) {
      fellBackForMissingCli = true;
      return;
    }
    ordered.push(trimmed);
  };
  pushUnique(requestedModel);
  pushUnique(fallbackModel);
  if (ordered.length === 0 && fallbackModel?.trim()) {
    ordered.push(fallbackModel.trim());
  }
  return { models: ordered, fellBackForMissingCli };
}

function extractPathsFromToolResult(rawResult: unknown): string[] {
  const paths: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          collect(JSON.parse(trimmed));
          return;
        } catch {
          return;
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== null && typeof item === 'object' && 'text' in item) {
          collect((item as { text?: unknown }).text);
        } else {
          collect(item);
        }
      }
      return;
    }
    if (value !== null && typeof value === 'object') {
      const rec = value as Record<string, unknown>;
      if (Array.isArray(rec.results)) {
        for (const item of rec.results) {
          if (item !== null && typeof item === 'object') {
            const p = (item as Record<string, unknown>).path;
            if (typeof p === 'string' && p.trim() !== '') paths.push(p.trim());
          }
        }
      }
      if (typeof rec.path === 'string' && rec.path.trim() !== '') {
        paths.push(rec.path.trim());
      }
    }
  };
  collect(rawResult);
  return paths;
}

function parseMessageObject(content: unknown): Record<string, unknown> | null {
  if (typeof content === 'string') {
    const trimmed = content.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      const candidate: unknown = JSON.parse(trimmed);
      if (candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate)) {
        return candidate as Record<string, unknown>;
      }
    } catch {
      return null;
    }
    return null;
  }
  if (content !== null && typeof content === 'object' && !Array.isArray(content)) {
    return content as Record<string, unknown>;
  }
  return null;
}

export function mergeRankedMemoryCallHits(callHitLists: readonly (readonly string[])[]): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  let maxLen = 0;
  for (const list of callHitLists) {
    if (list.length > maxLen) maxLen = list.length;
  }
  for (let rank = 0; rank < maxLen; rank += 1) {
    for (const list of callHitLists) {
      const id = list[rank];
      if (id !== undefined && !seen.has(id)) {
        seen.add(id);
        merged.push(id);
      }
    }
  }
  return merged;
}

export function extractMemorySearchIdsFromStreamRecords(
  records: readonly { kind: string; payload: unknown }[],
  relPathToEntryId: ReadonlyMap<string, string>,
): { retrievedIds: string[]; toolCalls: ObservedMemoryToolCall[] } {
  const callHitLists: string[][] = [];
  const toolCalls: ObservedMemoryToolCall[] = [];
  const openTools = new Map<string, { name: string; args: Record<string, unknown> }>();

  for (const record of records) {
    if (record.kind !== 'tool') continue;
    if (record.payload === null || typeof record.payload !== 'object') continue;
    const payload = record.payload as Record<string, unknown>;
    const callId =
      typeof payload.callId === 'string'
        ? payload.callId
        : typeof payload.call_id === 'string'
          ? payload.call_id
          : typeof payload.id === 'string'
            ? payload.id
            : null;
    const rawName = bareToolName(toolNameOfPayload(payload));
    const rawArgs = toolArgumentsOfPayload(payload);
    const parsedArgs =
      rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};
    const opened = callId !== null ? openTools.get(callId) : undefined;
    const resolvedName = rawName !== 'tool' ? rawName : (opened?.name ?? rawName);
    const resolvedArgs = Object.keys(parsedArgs).length > 0 ? parsedArgs : (opened?.args ?? {});
    if (callId !== null) {
      openTools.set(callId, { name: resolvedName, args: resolvedArgs });
    }
    const output = toolOutputOfPayload(payload);
    if (output === undefined || output === null) continue;
    const isError = toolIsErrorFromPayload(payload);
    const resultStr = typeof output === 'string' ? output : JSON.stringify(output);
    toolCalls.push({
      name: resolvedName,
      arguments: resolvedArgs,
      resultPreview: resultStr.slice(0, 600),
      ...(isError ? { isError: true } : {}),
    });
    if (callId !== null) openTools.delete(callId);
    const paths = extractPathsFromToolResult(output);
    const looksLikeMemorySearch =
      resolvedName === 'memory_search' || (resolvedName === 'tool' && paths.length > 0);
    if (!looksLikeMemorySearch || isError) continue;
    const callIds: string[] = [];
    for (const relPath of paths) {
      const entryId = relPathToEntryId.get(relPath);
      if (entryId !== undefined) callIds.push(entryId);
    }
    if (callIds.length > 0) callHitLists.push(callIds);
  }
  return { retrievedIds: mergeRankedMemoryCallHits(callHitLists), toolCalls };
}

export function extractMemorySearchIdsFromMessages(
  messages: readonly { role: string; content: unknown }[],
  relPathToEntryId: ReadonlyMap<string, string>,
): { retrievedIds: string[]; toolCalls: ObservedMemoryToolCall[] } {
  const callHitLists: string[][] = [];
  const toolCalls: ObservedMemoryToolCall[] = [];

  for (const row of messages) {
    const parsed = parseMessageObject(row.content);
    if (parsed === null || parsed.kind !== 'toolcall' || !('call' in parsed)) continue;
    const callParsed = toolCallRecordSchema.safeParse(parsed.call);
    if (!callParsed.success) continue;
    const call = callParsed.data;
    const name = bareToolName(call.name);
    const args =
      call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments)
        ? (call.arguments as Record<string, unknown>)
        : {};
    const resultStr =
      typeof call.result === 'string' ? call.result : JSON.stringify(call.result ?? '');
    toolCalls.push({
      name,
      arguments: args,
      resultPreview: resultStr.slice(0, 600),
      ...(call.isError === true ? { isError: true } : {}),
    });
    if (name !== 'memory_search' || call.isError === true) continue;
    const callIds: string[] = [];
    for (const relPath of extractPathsFromToolResult(call.result)) {
      const entryId = relPathToEntryId.get(relPath);
      if (entryId !== undefined) callIds.push(entryId);
    }
    if (callIds.length > 0) callHitLists.push(callIds);
  }
  return { retrievedIds: mergeRankedMemoryCallHits(callHitLists), toolCalls };
}

export function extractCoordinatorReplyText(
  messages: readonly { role: string; content: unknown }[],
): string {
  const replies: string[] = [];
  for (const row of messages) {
    if (row.role !== 'assistant') continue;
    const parsedObj = parseMessageObject(row.content);
    if (
      parsedObj !== null &&
      (parsedObj.kind === 'toolcall' ||
        parsedObj.kind === 'modelCall' ||
        parsedObj.kind === 'ask_user_question')
    ) {
      continue;
    }
    const text = extractText(row.content as string | Record<string, unknown>)?.trim();
    if (!text) continue;
    if (isStrictNoop(text, { isDirectUserTurn: true })) continue;
    replies.push(text);
  }
  return replies.join('\n\n').trim();
}

function seedTeamMemoryHaystack(s: TestServer, testCase: MemoryEvalCase): Map<string, string> {
  const scope = { teamId: s.team.id };
  const relPathToEntryId = new Map<string, string>();
  writeMemoryDocumentAtomic(
    { db: s.db, dataDir: s.dataDir },
    {
      scope,
      relPath: 'MEMORY.md',
      content: [
        '# Team Memory Index',
        '',
        'Team facts, policies, owners, and historical notes are stored as Markdown documents under `memory/`.',
        'Always use `memory_search` to look up relevant notes before answering factual questions, and prefer the newest timestamp when a fact has been updated.',
        '',
      ].join('\n'),
      createOnly: true,
      actor: 'coordinator',
    },
  );
  const sortedEntries: MemoryEntrySeed[] = expandCaseEntriesWithDistractors(testCase).sort(
    (a, b) => {
      const ta = Date.parse(a.timestamp);
      const tb = Date.parse(b.timestamp);
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
      return a.timestamp.localeCompare(b.timestamp);
    },
  );
  for (let i = 0; i < sortedEntries.length; i += 1) {
    const entry = sortedEntries[i];
    if (!entry) continue;
    const relPath = `memory/${safeMemoryDocName(entry.id, i)}.md`;
    const content = `# ${entry.id}\n\n[${entry.timestamp}] ${entry.text}\n`;
    const written = writeMemoryDocumentAtomic(
      { db: s.db, dataDir: s.dataDir },
      {
        scope,
        relPath,
        content,
        createOnly: true,
        actor: 'coordinator',
      },
    );
    const parsedMs = Date.parse(entry.timestamp);
    if (Number.isFinite(parsedMs)) {
      const tsDate = new Date(parsedMs);
      utimesSync(written.document.absPath, tsDate, tsDate);
    }
    relPathToEntryId.set(written.document.relPath, entry.id);
  }
  reconcileMemoryFts(s.db, s.dataDir, { teamId: s.team.id });
  return relPathToEntryId;
}

export async function runReadCaseViaRealCoordinator(options: {
  testCase: MemoryEvalCase;
  requestedModel?: string;
  fallbackModel: string | null;
  logger?: CoordinatorLogger;
}): Promise<RealCoordinatorReadResult> {
  const startedAt = Date.now();
  const { models, fellBackForMissingCli } = resolveBridgeCandidateModels(
    options.requestedModel,
    options.fallbackModel,
  );
  if (models.length === 0) {
    throw new Error('No runnable model available for real Coordinator memory eval');
  }
  const primaryModel = models[0] ?? '';
  const useDirectAcp = isDoubaoModelSpec(primaryModel);
  const shimDir = useDirectAcp ? '' : mkdtempSync(join(tmpdir(), 'cairn-mem-shim-'));
  const storageDir = mkdtempSync(join(tmpdir(), 'cairn-mem-coord-'));
  const bridge = useDirectAcp ? null : await startShimBridge(shimDir, models);
  const lane = bridge ? bridge.openCase() : null;
  const driver = await startCairnCliDriver();
  const monitor = createEvalChainMonitor({
    workDir: driver.homeDir,
    hostHome: homedir(),
    env: driver.env,
  });
  monitor.recordStage('cli_driver_boot');
  monitor.recordTouchedPath(storageDir);
  const s = driver.server;
  let coordinator: Coordinator | undefined;
  let acpSlotLease: Awaited<ReturnType<typeof acquireEvalSlot>> | undefined;
  const mcpCallHitLists: string[][] = [];
  const mcpObservedCalls: ObservedMemoryToolCall[] = [];

  try {
    const machineId = insertMachine(s, { name: 'eval-mem-machine' });
    s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    const relPathToEntryId = seedTeamMemoryHaystack(s, options.testCase);

    const acpRoute = useDirectAcp
      ? seedDoubaoAcpCoordinatorRoute(s, primaryModel, { dataDir: driver.homeDir })
      : null;
    if (!useDirectAcp && lane !== null) {
      seedBrokeredRoute(s, s.team.id, {
        providerId: 'mem-eval-gw',
        label: 'Memory Eval Real Coordinator Bridge',
        baseUrl: lane.url,
        api: 'openai-completions',
        apiKey: 'eval-stub-key',
        modelId: 'mem-eval-model',
      });
    } else {
      acpSlotLease = await acquireEvalSlot({ label: 'eval', weight: 2 });
    }

    const store = oarStreamStoreOf(s.ctx);
    coordinator = startCoordinator({
      machine: {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        box: s.secretBox,
        user: s.user,
        vapidKeys: s.vapidKeys,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        convHub: s.convHub,
        dataDir: s.dataDir,
      },
      storageDir,
      oarStreamStore: store,
      ...(acpRoute !== null ? { oarRegistry: acpRoute.oarRegistry } : {}),
      onMcpToolCall: (event) => {
        const name = bareToolName(event.name);
        mcpObservedCalls.push({
          name,
          arguments: event.arguments,
          ...(event.isError ? { isError: true } : {}),
        });
        if (name !== 'memory_search' || event.isError) return;
        const callIds: string[] = [];
        for (const relPath of extractPathsFromToolResult(event.result)) {
          const entryId = relPathToEntryId.get(relPath);
          if (entryId !== undefined) callIds.push(entryId);
        }
        if (callIds.length > 0) mcpCallHitLists.push(callIds);
      },
      logger: options.logger ?? SILENT_LOGGER,
      heartbeatMs: 1_000,
      tickMs: 3_600_000,
      stopPollMs: 50,
      streamIdleTimeoutMs: MODEL_TURN_TIMEOUT_MS + 20_000,
    });
    const live = coordinator;
    const hookEntry: CoordinatorHookEntry = { db: s.db, live };
    activeCoordinators.add(hookEntry);
    syncCoordinatorHooks();

    try {
      await driver.memoryLs({ json: true });

      const userPrompt = [
        'Please search team memory using memory_search and answer concisely based only on stored memories.',
        'If a newer timestamp updates an older fact, state the latest value clearly (historical notes are fine if marked superseded).',
        'If no stored memory contains the answer, clearly say you do not have that record.',
        '',
        `Question: ${options.testCase.query}`,
      ].join('\n');

      const chatRes = await driver.chat(userPrompt, {
        wait: true,
        timeoutMs: MODEL_TURN_TIMEOUT_MS,
        pollMs: 150,
        json: true,
      });
      if (chatRes.code !== 0) {
        throw new Error(`cairn_cli_chat_exit_${chatRes.code}: ${chatRes.stderr || chatRes.stdout}`);
      }
      const threadId = (chatRes.json as { threadId?: string } | undefined)?.threadId ?? '';
      if (!threadId) {
        throw new Error('cairn_cli_chat_missing_thread_id');
      }
      monitor.recordStage('cli_command_sent');

      await live.idle();
      monitor.recordStage('coordinator_turn');
      const histRes = await driver.history({ thread: threadId, limit: 100, json: true });
      const messages =
        (histRes.json as { messages?: Array<{ role: string; content: unknown }> } | undefined)
          ?.messages ?? [];

      const sessionId =
        s.db
          .select({ sessionId: chiefThread.sessionId })
          .from(chiefThread)
          .where(eq(chiefThread.id, threadId))
          .get()?.sessionId ?? '';
      const streamRecords = sessionId !== '' ? store.readAll(sessionId) : [];
      monitor.recordStreamRecords(streamRecords);
      monitor.recordStage('stream_collected');
      const chainTrace = monitor.finalizeAndAssert({
        requiredStages: [
          'cli_driver_boot',
          'cli_command_sent',
          'coordinator_turn',
          'stream_collected',
        ],
        strict: true,
      });
      const mcpRetrievedIds = mergeRankedMemoryCallHits(mcpCallHitLists);
      const fromStream = extractMemorySearchIdsFromStreamRecords(streamRecords, relPathToEntryId);
      const fromMessages = extractMemorySearchIdsFromMessages(messages, relPathToEntryId);
      const retrievedIds =
        mcpRetrievedIds.length > 0
          ? mcpRetrievedIds
          : fromStream.retrievedIds.length > 0
            ? fromStream.retrievedIds
            : fromMessages.retrievedIds;
      const toolCalls =
        mcpObservedCalls.length > 0
          ? mcpObservedCalls
          : fromStream.toolCalls.length > 0
            ? fromStream.toolCalls
            : fromMessages.toolCalls;

      const bridgeErr = lane?.lastBridgeError?.();
      const answer = extractCoordinatorReplyText(messages);
      if (answer === '' && bridgeErr) {
        throw new Error(`real_coordinator_bridge_error: ${bridgeErr}`);
      }
      const actualModel = bridge ? bridge.getActiveModel() : primaryModel;
      return {
        retrievedIds,
        answer,
        toolCalls,
        actualModel,
        fellBack:
          fellBackForMissingCli ||
          (options.requestedModel !== undefined && actualModel !== options.requestedModel),
        wallMs: Date.now() - startedAt,
        chainTrace,
      };
    } finally {
      activeCoordinators.delete(hookEntry);
      syncCoordinatorHooks();
    }
  } finally {
    await coordinator?.close().catch(() => {});
    acpSlotLease?.release();
    await bridge?.close().catch(() => {});
    await driver.close();
    rmSync(storageDir, { recursive: true, force: true });
    if (shimDir) rmSync(shimDir, { recursive: true, force: true });
  }
}
