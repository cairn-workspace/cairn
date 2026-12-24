import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { LANGFUSE_ATTR } from '@cairn/shared/genai-conventions';
import { otlpRootSpanIdOfBuild, otlpTraceIdOfBuild } from '@cairn/shared/otel';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import {
  build as buildTable,
  project as projectTable,
  todo as todoTable,
} from '../src/db/schema.js';
import {
  emitOarWorkerSessionSpans,
  emitRuntimeBuildSpan,
  flushRuntimeOtel,
  shutdownRuntimeOtel,
} from '../src/runtime-otel.js';
import { bootServer, type TestServer } from './helpers.js';

interface CapturedOtlp {
  url: string;
  authorization: string | undefined;
  body: {
    resourceSpans: {
      resource: { attributes: { key: string; value: unknown }[] };
      scopeSpans: {
        scope: { name: string };
        spans: {
          traceId: string;
          spanId: string;
          parentSpanId?: string;
          name: string;
          status?: { code: number; message: string };
          attributes: { key: string; value: unknown }[];
        }[];
      }[];
    }[];
  };
}

const received: CapturedOtlp[] = [];
let server: Server | undefined;
let silent: Server | undefined;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push({
        url: `http://127.0.0.1${req.url ?? ''}`,
        authorization: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      res.setHeader('content-type', 'application/json');
      res.end('{}');
    });
  });
  await new Promise<void>((done) => server?.listen(0, '127.0.0.1', done));
  env.CAIRN_OTEL_ENDPOINT = `http://pk:sk@127.0.0.1:${(server.address() as AddressInfo).port}/api/public/otel`;
  silent = createServer(() => {});
  await new Promise<void>((done) => silent?.listen(0, '127.0.0.1', done));
});

afterAll(async () => {
  await shutdownRuntimeOtel();
  server?.close();
  silent?.closeAllConnections();
  silent?.close();
});

function capture(): CapturedOtlp[] {
  received.splice(0);
  return received;
}

const disposables: (() => void)[] = [];
afterEach(() => {
  for (const d of disposables.splice(0)) d();
});

interface World {
  s: TestServer;
  buildId: string;
  todoId: string;
}

function makeWorld(): World {
  const s = bootServer();
  disposables.push(() => s.dispose());
  const suffix = Math.random().toString(36).slice(2);
  const todoId = `todo-${suffix}`;
  const buildId = `build-${suffix}`;
  s.db
    .insert(projectTable)
    .values({ id: `proj-${suffix}`, name: 'probe', teamId: s.team.id })
    .run();
  s.db
    .insert(todoTable)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId: `proj-${suffix}`,
      seqNum: 1,
      title: 'runtime otel probe',
      phase: 'building',
      phaseAt: 1_700_000_000_000,
    })
    .run();
  s.db
    .insert(buildTable)
    .values({
      id: buildId,
      todoId,
      withPlan: false,
      triggerSource: 'user',
      baseSha: 'sha-base',
      harnessHash: 'hash-harness',
      createdAt: 1_700_000_000_000,
    })
    .run();
  return { s, buildId, todoId };
}

const env = {
  CAIRN_OTEL_ENDPOINT: '',
  CAIRN_OTEL_HEADERS: 'x-langfuse-ingestion-version=4',
};

describe('emitRuntimeBuildSpan', () => {
  test('pushes the invoke_agent root span covering the build lifetime', async () => {
    const { s, buildId } = makeWorld();
    const captured = capture();
    emitRuntimeBuildSpan(s.db, buildId, 'done', env);
    await flushRuntimeOtel();
    expect(captured).toHaveLength(1);
    const span = captured[0]!.body.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
    expect(span.traceId).toBe(otlpTraceIdOfBuild(buildId));
    expect(span.spanId).toBe(otlpRootSpanIdOfBuild(buildId));
    expect(span.name).toBe('invoke_agent');
    expect(span.parentSpanId).toBeUndefined();
    const attrs = Object.fromEntries(span.attributes.map((a) => [a.key, a.value]));
    expect(attrs['gen_ai.operation.name']).toEqual({ stringValue: 'invoke_agent' });
    expect(attrs['cairn.build_id']).toEqual({ stringValue: buildId });
    expect(attrs['cairn.base_sha']).toEqual({ stringValue: 'sha-base' });
    expect(attrs['cairn.harness_hash']).toEqual({ stringValue: 'hash-harness' });
  });

  test.each(['failed', 'cancelled'] as const)(
    'exports the todo and sanitized reason on a %s build root',
    async (outcome) => {
      const { s, buildId, todoId } = makeWorld();
      s.db
        .update(buildTable)
        .set({ errorMessage: 'OAuth failed\nBearer secret at http://192.0.2.1' })
        .where(eq(buildTable.id, buildId))
        .run();
      const captured = capture();
      emitRuntimeBuildSpan(s.db, buildId, outcome, env);
      await flushRuntimeOtel();
      const span = captured[0]!.body.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
      const attrs = Object.fromEntries(span.attributes.map((a) => [a.key, a.value]));
      expect(span.status).toEqual({ code: 2, message: 'OAuth failed <redacted> at http://<ip>' });
      expect(attrs['cairn.error_message']).toEqual({ stringValue: span.status?.message });
      expect(attrs['cairn.todo_id']).toEqual({ stringValue: todoId });
    },
  );

  test('marks failed and cancelled builds as error', async () => {
    const { s, buildId } = makeWorld();
    const captured = capture();
    emitRuntimeBuildSpan(s.db, buildId, 'failed', env);
    await flushRuntimeOtel();
    emitRuntimeBuildSpan(s.db, buildId, 'cancelled', env);
    await flushRuntimeOtel();
    expect(captured).toHaveLength(2);
    expect(captured[0]!.body.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.status).toEqual({
      code: 2,
      message: 'failed',
    });
    expect(captured[1]!.body.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.status).toEqual({
      code: 2,
      message: 'cancelled',
    });
  });

  test('does nothing when no endpoint is configured', async () => {
    const { s, buildId } = makeWorld();
    const captured = capture();
    emitRuntimeBuildSpan(s.db, buildId, 'done', {});
    await flushRuntimeOtel();
    expect(captured).toEqual([]);
  });
});

describe('emitOarWorkerSessionSpans', () => {
  test('emits worker root invoke_agent, chat generation, and tool spans with secret redaction', async () => {
    const captured = capture();
    const sessionId = 'sess-worker-otel-1';
    const baseAt = Date.now() - 5_000;
    emitOarWorkerSessionSpans(
      {
        sessionId,
        teamId: 'team-1',
        projectId: 'proj-1',
        parentChiefThreadId: 'chief-thread-9',
        runtime: 'pi',
        status: 'completed',
        model: 'opencode-go/iceman-contributor-free',
        prompt: 'Fix auth bug with Bearer secret-token-123',
        createdAt: baseAt,
        endedAt: baseAt + 4_000,
        records: [
          {
            sessionId,
            runEpoch: 1,
            globalSeq: 1,
            oarSeq: 1,
            at: baseAt + 100,
            kind: 'user',
            payload: { text: 'Fix auth bug with Bearer secret-token-123' },
          },
          {
            sessionId,
            runEpoch: 1,
            globalSeq: 2,
            oarSeq: 2,
            at: baseAt + 500,
            kind: 'tool',
            payload: {
              stage: 'started',
              callId: 'call-1',
              tool: 'bash',
              input: { command: 'pnpm test' },
            },
          },
          {
            sessionId,
            runEpoch: 1,
            globalSeq: 3,
            oarSeq: 3,
            at: baseAt + 1_200,
            kind: 'tool',
            payload: {
              stage: 'ended',
              callId: 'call-1',
              tool: 'bash',
              result: 'failed',
              exitCode: 1,
              content: [{ type: 'text', text: '1 failed' }],
            },
          },
          {
            sessionId,
            runEpoch: 1,
            globalSeq: 4,
            oarSeq: 4,
            at: baseAt + 2_000,
            kind: 'assistant',
            payload: { text: 'Fixed and verified.' },
          },
          {
            sessionId,
            runEpoch: 1,
            globalSeq: 5,
            oarSeq: 5,
            at: baseAt + 2_500,
            kind: 'usage',
            payload: {
              tokens: { input: 120, output: 45, cacheRead: 30, cacheWrite: 10 },
            },
          },
        ],
      },
      env,
    );
    await flushRuntimeOtel();
    expect(captured).toHaveLength(1);
    const spans = captured[0]!.body.resourceSpans[0]!.scopeSpans[0]!.spans;
    const root = spans.find((s) => s.name === 'invoke_agent');
    const chat = spans.find((s) => s.name === 'chat iceman-contributor-free');
    const tool = spans.find((s) => s.name === 'execute_tool bash');
    expect(root).toBeDefined();
    expect(root?.traceId).toBe(otlpTraceIdOfBuild(sessionId));
    expect(root?.spanId).toBe(otlpRootSpanIdOfBuild(sessionId));
    const rootAttrs = Object.fromEntries(root!.attributes.map((a) => [a.key, a.value]));
    expect(rootAttrs[LANGFUSE_ATTR.traceName]).toEqual({ stringValue: 'worker-session' });
    expect(rootAttrs[LANGFUSE_ATTR.sessionId]).toEqual({ stringValue: 'chief-thread-9' });
    expect(JSON.stringify(rootAttrs['langfuse.observation.input'])).not.toContain(
      'secret-token-123',
    );
    expect(chat?.parentSpanId).toBe(otlpRootSpanIdOfBuild(sessionId));
    const chatAttrs = Object.fromEntries(chat!.attributes.map((a) => [a.key, a.value]));
    expect(chatAttrs['gen_ai.usage.input_tokens']).toEqual({ intValue: 120 });
    expect(chatAttrs['gen_ai.usage.output_tokens']).toEqual({ intValue: 45 });
    expect(tool?.parentSpanId).toBe(otlpRootSpanIdOfBuild(sessionId));
    expect(tool?.status?.code).toBe(2);
  });
});
