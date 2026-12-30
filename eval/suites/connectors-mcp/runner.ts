import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type McpConnectorTool, toolCallRecordSchema } from '@cairn/shared';
import { asc, eq } from 'drizzle-orm';
import { chiefMessage, chiefThread, mcpConnector } from '../../../apps/server/src/db/schema.js';
import { isStrictNoop } from '../../../apps/server/src/lib/noop.js';
import { setCoordinatorWake } from '../../../apps/server/src/services/coordinator/coordinator-context.js';
import {
  type Coordinator,
  startCoordinator,
} from '../../../apps/server/src/services/coordinator/index.js';
import { extractText } from '../../../apps/server/src/services/coordinator/service.js';
import { oarStreamStoreOf } from '../../../apps/server/src/services/oar/oar-worker-dispatch-context.js';
import { seedDoubaoAcpCoordinatorRoute } from '../../harness/acp-coordinator.js';
import { startCairnCliDriver } from '../../harness/cairn-cli-driver.js';
import { isDoubaoModelSpec } from '../../harness/cli-model.js';
import { acquireEvalSlot } from '../../harness/eval-slot.js';
import { seedBrokeredRoute } from '../../harness/script.js';
import { createEvalChainMonitor } from '../../harness/trace-invariants.js';
import {
  collectCoordinatorTurnFailure,
  formatCoordinatorTurnIncompleteReason,
} from '../coordinator/observed-calls.js';
import { startShimBridge, unwrapObservedToolCall } from '../coordinator/runner.js';
import { gradeConnectorsMcpCase, loadConnectorsMcpSuite } from './grader.js';
import type {
  ConnectorSeed,
  ConnectorsMcpCase,
  ConnectorsMcpGrade,
  ConnectorsMcpObservation,
} from './schema.js';

const DEFAULT_MODEL = 'doubao/person-deepseek-v4-1-flash-261017';
const PUBLIC_DNS_STUB = async () => [{ address: '93.184.216.34', family: 4 as const }];

export function createConnectorsEvalLogger(turnErrors: string[]) {
  return {
    info: () => {},
    warn: () => {},
    error: (obj: Record<string, unknown>, message: string) => {
      const turnErr = collectCoordinatorTurnFailure(message, obj);
      if (turnErr !== null) turnErrors.push(turnErr);
    },
  };
}

export function resolveConnectorsIncompleteReason(
  turnErrors: readonly string[],
  chainTrace: { readonly ok: boolean; readonly violations: readonly string[] },
): string | undefined {
  return (
    formatCoordinatorTurnIncompleteReason(turnErrors) ??
    (!chainTrace.ok ? `chain_trace_violation:${chainTrace.violations.join(' | ')}` : undefined)
  );
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: { name?: string; arguments?: unknown };
}

function jsonRpcOk(id: string | number | null | undefined, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, result }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function buildMcpFetch(
  connectors: readonly ConnectorSeed[],
  recorded: Array<{ slug: string; tool: string; args: unknown }>,
): typeof globalThis.fetch {
  const byEndpoint = new Map(
    connectors.map((c) => {
      const u = new URL(c.url);
      return [`${u.origin}${u.pathname}`, c];
    }),
  );
  const byOrigin = new Map(connectors.map((c) => [new URL(c.url).origin, c]));
  return async (input, init) => {
    const request = new Request(input, init);
    const reqUrl = new URL(request.url);
    const seed =
      byEndpoint.get(`${reqUrl.origin}${reqUrl.pathname}`) ?? byOrigin.get(reqUrl.origin);
    if (!seed) return new Response('connector not found', { status: 404 });

    let rpc: JsonRpcRequest = {};
    try {
      rpc = JSON.parse(await request.text()) as JsonRpcRequest;
    } catch {
      return new Response('invalid json-rpc body', { status: 400 });
    }

    if (rpc.method === 'initialize') {
      return jsonRpcOk(rpc.id, {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: seed.slug, version: '1.0.0' },
      });
    }
    if (rpc.method === 'notifications/initialized') {
      return new Response(null, { status: 202 });
    }
    if (rpc.method === 'tools/list') {
      return jsonRpcOk(rpc.id, { tools: toStoredTools(seed) });
    }
    if (rpc.method === 'tools/call') {
      const toolName = rpc.params?.name ?? '';
      const tool = seed.tools.find((t) => t.name === toolName);
      recorded.push({ slug: seed.slug, tool: toolName, args: rpc.params?.arguments ?? {} });
      if (!tool) {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id ?? null,
            error: { code: -32601, message: `Unknown tool: ${toolName}` },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (tool.httpStatus !== undefined && tool.httpStatus >= 400) {
        return new Response(tool.errorBody ?? 'connector error', { status: tool.httpStatus });
      }
      return jsonRpcOk(rpc.id, {
        content: [{ type: 'text', text: tool.responseText }],
      });
    }
    return new Response(null, { status: 404 });
  };
}

function toStoredTools(seed: ConnectorSeed): McpConnectorTool[] {
  return seed.tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: {
      ...(t.readOnlyHint ? { readOnlyHint: true } : {}),
      ...(t.destructiveHint ? { destructiveHint: true } : {}),
    },
  }));
}

export async function runConnectorsMcpCase(
  testCase: ConnectorsMcpCase,
  bridgeUrl: string | null,
  modelSpec?: string,
): Promise<ConnectorsMcpObservation> {
  const startedAt = Date.now();
  const backendCalls: Array<{ slug: string; tool: string; args: unknown }> = [];
  const mcpFetch = buildMcpFetch(testCase.connectors, backendCalls);
  const driver = await startCairnCliDriver({
    serverOpts: {
      mcpFetch,
      mcpDnsLookupFn: PUBLIC_DNS_STUB,
    },
  });
  const monitor = createEvalChainMonitor({
    workDir: driver.homeDir,
    hostHome: homedir(),
    env: driver.env,
  });
  monitor.recordStage('cli_driver_boot');
  const s = driver.server;
  const storageDir = mkdtempSync(join(tmpdir(), 'eval-connectors-mcp-'));
  monitor.recordTouchedPath(storageDir);
  let coordinator: Coordinator | undefined;
  let acpSlotLease: Awaited<ReturnType<typeof acquireEvalSlot>> | undefined;
  const observedMcpCalls: Array<{
    name: string;
    arguments: Record<string, unknown>;
    isError?: boolean;
  }> = [];

  try {
    setCoordinatorWake(() => {});
    for (const seed of testCase.connectors) {
      const secretNames = Object.keys(seed.headerSecrets);
      const oauthCipher =
        seed.authKind === 'oauth'
          ? s.secretBox.seal(
              JSON.stringify({
                client: {
                  client_id: 'cairn-eval-client',
                  redirect_uris: ['https://cairne.org/callback'],
                },
                accessToken: 'cairn-eval-oauth-token',
                refreshToken: null,
                expiresAt: Date.now() + 3_600_000,
              }),
            )
          : null;
      s.db
        .insert(mcpConnector)
        .values({
          id: `conn-${seed.slug}`,
          teamId: s.team.id,
          slug: seed.slug,
          label: seed.label,
          url: seed.url,
          headerNames: secretNames,
          valuesCipher:
            secretNames.length > 0 ? s.secretBox.seal(JSON.stringify(seed.headerSecrets)) : null,
          authKind: seed.authKind,
          oauthCipher,
          status: seed.status,
          toolCount: seed.tools.length,
          toolsJson: toStoredTools(seed),
          checkedAt: Date.now(),
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })
        .run();
    }

    const useDirectAcp =
      bridgeUrl === null && modelSpec !== undefined && isDoubaoModelSpec(modelSpec);
    const acpRoute = useDirectAcp
      ? seedDoubaoAcpCoordinatorRoute(s, modelSpec, {
          acpHomeDir: driver.homeDir,
          serverDataDir: s.dataDir,
        })
      : null;
    if (!useDirectAcp) {
      seedBrokeredRoute(s, s.team.id, {
        providerId: 'mcp-eval-gw',
        label: 'MCP Eval Bridge',
        baseUrl: bridgeUrl ?? '',
        api: 'openai-completions',
        apiKey: 'eval-stub-key',
        modelId: 'mcp-eval-model',
      });
    } else {
      acpSlotLease = await acquireEvalSlot({ label: 'eval', weight: 2 });
    }

    const store = oarStreamStoreOf(s.ctx);
    const coordinatorTurnErrors: string[] = [];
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
        dataDir: driver.homeDir,
        mcpFetch,
        dnsLookupFn: PUBLIC_DNS_STUB,
      },
      storageDir,
      oarStreamStore: store,
      ...(acpRoute !== null ? { oarRegistry: acpRoute.oarRegistry } : {}),
      onMcpToolCall: (event) => {
        const unwrapped = unwrapObservedToolCall(event.name, event.arguments);
        observedMcpCalls.push({
          name: unwrapped.name,
          arguments: unwrapped.arguments,
          ...(event.isError ? { isError: true } : {}),
        });
      },
      logger: createConnectorsEvalLogger(coordinatorTurnErrors),
      heartbeatMs: 1_000,
      tickMs: 3_600_000,
      stopPollMs: 50,
    });

    const sent = await driver.chat(testCase.userPrompt, { noWait: true, json: true });
    if (sent.code !== 0) {
      const chainTrace = monitor.finalizeAndAssert({
        requiredStages: ['cli_driver_boot', 'cli_command_sent'],
      });
      return {
        caseId: testCase.id,
        toolCalls: [],
        backendCalls,
        replyTexts: [],
        askQuestions: [],
        wallMs: Date.now() - startedAt,
        incompleteReason: `chat_exit_${sent.code}`,
        chainTrace,
      };
    }
    monitor.recordStage('cli_command_sent');
    const threadId = (sent.json as { threadId?: string } | undefined)?.threadId ?? '';
    coordinator.wake(threadId);
    await coordinator.idle();
    monitor.recordStage('coordinator_turn');

    if (backendCalls.length > 0) {
      monitor.recordStage('mcp_backend_called');
    }

    const sessionId =
      s.db
        .select({ sessionId: chiefThread.sessionId })
        .from(chiefThread)
        .where(eq(chiefThread.id, threadId))
        .get()?.sessionId ?? '';
    if (sessionId !== '') {
      monitor.recordStreamRecords(store.readAll(sessionId));
    }
    monitor.recordStage('stream_collected');

    const rows = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .orderBy(asc(chiefMessage.createdAt))
      .all();
    const rowToolCalls: Array<{
      name: string;
      arguments: Record<string, unknown>;
      isError?: boolean;
    }> = [];
    const replyTexts: string[] = [];
    const askQuestions: string[] = [];

    for (const row of rows) {
      const c = row.content as Record<string, unknown> | string | null;
      if (c && typeof c === 'object') {
        if (c.kind === 'toolcall' && 'call' in c) {
          const parsed = toolCallRecordSchema.safeParse(c.call);
          if (parsed.success) {
            const rawArgs =
              parsed.data.arguments &&
              typeof parsed.data.arguments === 'object' &&
              !Array.isArray(parsed.data.arguments)
                ? (parsed.data.arguments as Record<string, unknown>)
                : {};
            const unwrapped = unwrapObservedToolCall(parsed.data.name, rawArgs);
            rowToolCalls.push({
              name: unwrapped.name,
              arguments: unwrapped.arguments,
              ...(parsed.data.isError === true ? { isError: true } : {}),
            });
          }
          continue;
        }
        if (c.kind === 'ask_user_question' && Array.isArray(c.questions)) {
          askQuestions.push(JSON.stringify(c.questions));
          continue;
        }
      }
      if (row.role === 'assistant') {
        const text = extractText(c)?.trim();
        if (text && !isStrictNoop(text, { isDirectUserTurn: true })) replyTexts.push(text);
      }
    }

    const toolCalls = observedMcpCalls.length > 0 ? observedMcpCalls : rowToolCalls;
    const chainTrace = monitor.finalizeAndAssert({
      requiredStages: [
        'cli_driver_boot',
        'cli_command_sent',
        'coordinator_turn',
        'stream_collected',
      ],
    });
    const incompleteReason = resolveConnectorsIncompleteReason(coordinatorTurnErrors, chainTrace);

    return {
      caseId: testCase.id,
      toolCalls,
      backendCalls,
      replyTexts,
      askQuestions,
      wallMs: Date.now() - startedAt,
      ...(incompleteReason !== undefined ? { incompleteReason } : {}),
      chainTrace,
    };
  } catch (err) {
    const chainTrace = monitor.finalizeAndAssert({
      requiredStages: ['cli_driver_boot'],
    });
    return {
      caseId: testCase.id,
      toolCalls: [],
      backendCalls,
      replyTexts: [],
      askQuestions: [],
      wallMs: Date.now() - startedAt,
      incompleteReason: err instanceof Error ? err.message : String(err),
      chainTrace,
    };
  } finally {
    await coordinator?.close().catch(() => {});
    acpSlotLease?.release();
    await driver.close().catch(() => {});
    rmSync(storageDir, { recursive: true, force: true });
  }
}

export async function runConnectorsMcpSuite(opts: {
  model: string;
  fallbackModel?: string;
  split?: 'dev' | 'holdout' | 'all';
  ids?: readonly string[];
  repeats?: number;
  outPath?: string;
}) {
  const suite = loadConnectorsMcpSuite();
  const split = opts.split ?? 'all';
  const selected = suite.cases.filter(
    (c) => (split === 'all' || c.split === split) && (opts.ids ? opts.ids.includes(c.id) : true),
  );
  const repeats = opts.repeats ?? 1;
  const models = [
    opts.model,
    ...(opts.fallbackModel && opts.fallbackModel !== 'none' && opts.fallbackModel !== opts.model
      ? [opts.fallbackModel]
      : []),
  ];
  const useDirectAcp = isDoubaoModelSpec(opts.model);
  const shimDir = useDirectAcp ? '' : mkdtempSync(join(tmpdir(), 'connectors-mcp-shim-'));
  const bridge = useDirectAcp ? null : await startShimBridge(shimDir, models);
  const grades: ConnectorsMcpGrade[] = [];
  try {
    for (const testCase of selected) {
      for (let i = 0; i < repeats; i += 1) {
        const lane = bridge ? bridge.openCase() : null;
        const obs = await runConnectorsMcpCase(testCase, lane ? lane.url : null, opts.model);
        const grade = gradeConnectorsMcpCase(testCase, obs);
        grades.push(grade);
        console.log(
          `[${grade.infraError ? 'INFRA_ERROR' : grade.passed ? 'PASS' : 'FAIL'}] ${testCase.id}#${i + 1} (${grade.wallMs}ms) ${grade.reasons.join('; ')}`,
        );
      }
    }
  } finally {
    await bridge?.close();
    if (shimDir) rmSync(shimDir, { recursive: true, force: true });
  }
  const output = {
    model: opts.model,
    results: grades.map((g, idx) => ({
      caseId: repeats > 1 ? `${g.caseId}#${(idx % repeats) + 1}` : g.caseId,
      split: g.split,
      dimension: g.dimension,
      passed: g.passed,
      infraError: g.infraError,
      reasons: [...g.reasons],
      wallMs: g.wallMs,
      ...(g.chainTrace !== undefined ? { chainTrace: g.chainTrace } : {}),
    })),
  };
  if (opts.outPath) {
    const dest = resolve(opts.outPath);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, `${JSON.stringify(output, null, 2)}\n`);
  }
  return output;
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const flag = (name: string) => {
    const at = process.argv.indexOf(`--${name}`);
    return at < 0 ? undefined : process.argv[at + 1];
  };
  const rawSplit = flag('split');
  const split: 'dev' | 'holdout' | 'all' =
    rawSplit === 'dev' || rawSplit === 'holdout' ? rawSplit : 'all';
  const ids = flag('ids')?.split(',').filter(Boolean);
  const repeatsRaw = Number(flag('repeats') ?? '1');
  const report = await runConnectorsMcpSuite({
    model: flag('model') ?? process.env.CAIRN_EVAL_MODEL ?? DEFAULT_MODEL,
    fallbackModel: flag('fallback-model') ?? process.env.CAIRN_EVAL_FALLBACK_MODEL,
    split,
    ...(ids && ids.length > 0 ? { ids } : {}),
    repeats: Number.isInteger(repeatsRaw) && repeatsRaw > 0 ? repeatsRaw : 1,
    ...(flag('out') ? { outPath: flag('out') } : {}),
  });
  const scored = report.results.filter((r) => !r.infraError);
  process.exit(scored.length === 0 ? 1 : scored.every((r) => r.passed) ? 0 : 1);
}
