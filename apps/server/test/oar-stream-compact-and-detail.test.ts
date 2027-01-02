import {
  gitReceiptStreamPayload,
  OAR_TOOL_PAYLOAD_ORIGINAL_CHARS_KEY,
  OAR_TOOL_PAYLOAD_TRUNCATED_KEY,
} from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import {
  compactWorkerStreamRecord,
  WORKER_TOOL_PREVIEW_MAX_STRING_CHARS,
} from '../src/runtime/oar/oar-stream-compact.js';
import { bootServer, insertMachine, machineToken, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-compact-detail';
const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function ownerHeaders() {
  return { authorization: `Bearer ${OWNER_TOKEN}` };
}

async function createWorkerSession(s: TestServer, machineId: string, token: string) {
  const response = await s.app.request('/api/machine/oar/sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'pi',
      runtimeSessionId: `pi-${machineId}`,
    }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { session: { id: string } };
  return body.session;
}

describe('worker stream tool compaction and single-record detail route', () => {
  test('compacts oversized tool payloads on worker read while keeping metadata, git receipts, and assistant replies intact', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'mini-perf' });
    const token = machineToken(s, machineId);
    const session = await createWorkerSession(s, machineId, token);

    const hugeOutput = `${'line-of-test-log-0123456789\n'.repeat(4000)}TAIL_MARKER_999`;
    const hugeAssistant = `Final report:\n\n${'summary '.repeat(1200)}END_OF_REPORT`;
    const receiptFiles = Array.from({ length: 60 }, (_, index) => `src/file-${index}.ts`);
    const receiptPayload = gitReceiptStreamPayload({
      branch: `cairn/task-${session.id}`,
      headSha: 'a'.repeat(40),
      ahead: 2,
      files: receiptFiles,
      pushed: true,
      reason: null,
    });

    const store = oarStreamStoreOf(s.ctx);
    await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: 1000,
          kind: 'user',
          payload: { text: 'Run tests and summarize' },
        },
        {
          oarSeq: 1,
          at: 1001,
          kind: 'tool',
          payload: {
            kind: 'tool_call_started',
            callId: 'call-1',
            name: 'write',
            input: { file_path: 'src/big.ts', content: 'export const x = 1;\n'.repeat(2500) },
          },
        },
        {
          oarSeq: 2,
          at: 1002,
          kind: 'tool',
          payload: {
            kind: 'tool_call_ended',
            callId: 'call-1',
            name: 'bash',
            stage: 'ended',
            result: 'ok',
            durationMs: 420,
            input: { command: 'pnpm test' },
            output: hugeOutput,
          },
        },
        {
          oarSeq: 3,
          at: 1003,
          kind: 'tool',
          payload: receiptPayload,
        },
        {
          oarSeq: 4,
          at: 1004,
          kind: 'assistant',
          payload: { text: hugeAssistant },
        },
      ],
    });

    const compactRes = await s.app.request(
      `/api/oar/sessions/${session.id}/records?viewKind=worker`,
      { headers: ownerHeaders() },
    );
    expect(compactRes.status).toBe(200);
    const compactBody = (await compactRes.json()) as {
      records: Array<{ globalSeq: number; kind: string; payload: Record<string, unknown> }>;
    };
    expect(compactBody.records).toHaveLength(5);

    const startedTool = compactBody.records[1]?.payload;
    expect(startedTool?.[OAR_TOOL_PAYLOAD_TRUNCATED_KEY]).toBe(true);
    expect((startedTool?.input as Record<string, unknown>)?.file_path).toBe('src/big.ts');
    const clippedContent = String((startedTool?.input as Record<string, unknown>)?.content ?? '');
    expect(clippedContent.length).toBeLessThanOrEqual(WORKER_TOOL_PREVIEW_MAX_STRING_CHARS + 1);

    const endedTool = compactBody.records[2]?.payload;
    expect(endedTool?.[OAR_TOOL_PAYLOAD_TRUNCATED_KEY]).toBe(true);
    expect(Number(endedTool?.[OAR_TOOL_PAYLOAD_ORIGINAL_CHARS_KEY])).toBeGreaterThan(100_000);
    expect(endedTool?.name).toBe('bash');
    expect(endedTool?.callId).toBe('call-1');
    expect(endedTool?.durationMs).toBe(420);
    expect((endedTool?.input as Record<string, unknown>)?.command).toBe('pnpm test');
    expect(String(endedTool?.output ?? '')).not.toContain('TAIL_MARKER_999');
    expect(String(endedTool?.output ?? '').length).toBeLessThanOrEqual(
      WORKER_TOOL_PREVIEW_MAX_STRING_CHARS + 1,
    );

    const gitReceiptRow = compactBody.records[3]?.payload;
    expect(gitReceiptRow?.[OAR_TOOL_PAYLOAD_TRUNCATED_KEY]).toBeUndefined();
    expect((gitReceiptRow?.output as { files?: string[] } | undefined)?.files).toHaveLength(60);

    const assistantRow = compactBody.records[4]?.payload;
    expect(assistantRow?.text).toBe(hugeAssistant);

    const detailRes = await s.app.request(`/api/oar/sessions/${session.id}/records/3`, {
      headers: ownerHeaders(),
    });
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as {
      record: { globalSeq: number; payload: Record<string, unknown> };
    };
    expect(detailBody.record.globalSeq).toBe(3);
    expect(detailBody.record.payload[OAR_TOOL_PAYLOAD_TRUNCATED_KEY]).toBeUndefined();
    expect(detailBody.record.payload.output).toBe(hugeOutput);

    const fullRes = await s.app.request(
      `/api/oar/sessions/${session.id}/records?viewKind=worker&full=1`,
      { headers: ownerHeaders() },
    );
    expect(fullRes.status).toBe(200);
    const fullBody = (await fullRes.json()) as {
      records: Array<{ payload: Record<string, unknown> }>;
    };
    expect(fullBody.records[2]?.payload.output).toBe(hugeOutput);

    const missingRes = await s.app.request(`/api/oar/sessions/${session.id}/records/999`, {
      headers: ownerHeaders(),
    });
    expect(missingRes.status).toBe(404);

    const invalidRes = await s.app.request(`/api/oar/sessions/${session.id}/records/not-a-seq`, {
      headers: ownerHeaders(),
    });
    expect(invalidRes.status).toBe(400);
  });

  test('does not mutate small tool records or store cache entries', () => {
    const small = {
      sessionId: 'session-1',
      runEpoch: 1,
      oarSeq: 0,
      globalSeq: 1,
      at: 10,
      kind: 'tool' as const,
      payload: { name: 'read', input: { path: 'README.md' }, output: 'hello world' },
    };
    expect(compactWorkerStreamRecord(small)).toBe(small);
  });

  test('a folded page shows the question and the answer behind a long thought, and pages on without a gap', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'mini-fold' });
    const session = await createWorkerSession(s, machineId, machineToken(s, machineId));
    const turn = (n: number) => [
      { kind: 'user' as const, payload: { text: `Question ${n}` } },
      ...Array.from({ length: 400 }, (_, i) => ({
        kind: 'thinking' as const,
        payload: { frameType: 'agent_thought_chunk', content: { kind: 'text', text: `${i} ` } },
      })),
      {
        kind: 'assistant' as const,
        payload: { frameType: 'agent_message_chunk', text: `Answer ${n}` },
      },
    ];
    const records = [1, 2, 3, 4, 5]
      .flatMap(turn)
      .map((r, oarSeq) => ({ ...r, oarSeq, at: 1000 + oarSeq }));
    for (let i = 0; i < records.length; i += 500)
      await oarStreamStoreOf(s.ctx).append({
        sessionId: session.id,
        runEpoch: 1,
        records: records.slice(i, i + 500),
      });
    const read = async (query: string) => {
      const res = await s.app.request(
        `/api/oar/sessions/${session.id}/records?viewKind=worker&${query}`,
        { headers: ownerHeaders() },
      );
      expect(res.status).toBe(200);
      return (await res.json()) as {
        records: { kind: string; globalSeq: number; lastSeq?: number }[];
        nextBeforeSeq: number | null;
      };
    };
    expect((await read('limit=200')).records.some((r) => r.kind === 'user')).toBe(false);
    const newest = await read('limit=5&fold=1');
    expect(newest.records.map((r) => r.kind)).toEqual(
      [3, 4, 5].flatMap(() => ['user', 'thinking', 'assistant']),
    );
    const earlier = await read(`limit=5&fold=1&beforeSeq=${newest.nextBeforeSeq}`);
    expect(earlier.records.at(-1)?.globalSeq).toBe((newest.nextBeforeSeq ?? 0) - 1);
    expect(earlier.records[0]?.globalSeq).toBe(1);
    expect(earlier.nextBeforeSeq).toBeNull();
  });
});
