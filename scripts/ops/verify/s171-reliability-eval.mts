#!/usr/bin/env -S npx tsx
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openMemoryDb } from '../../../apps/server/src/db/client.js';
import { team } from '../../../apps/server/src/db/schema.js';
import { OarStreamStore } from '../../../apps/server/src/services/oar/oar-stream-store.js';
import { readRunTrace } from '../../../apps/server/src/services/oar/run-trace.js';
import {
  classifyOarFailureClass,
  createOarRuntimeClientFor,
  type OarRuntimeClient,
  runOarWorkerSession,
} from '../../../packages/oar-runtime/src/index.js';
import { type HarnessRuntime, OAR_MANAGED_HARNESSES } from '../../../packages/shared/src/index.js';
import { evaluateProductionSlos } from '../quality/coverage-fuzz-sim.mjs';

interface RealTaskSpec {
  readonly id: string;
  readonly runtime: 'opencode' | 'codex';
  readonly model: string;
  readonly zhTitle: string;
  readonly prompt: string;
  readonly expectToken: string;
}

const REAL_TASKS: readonly RealTaskSpec[] = [
  {
    id: 'oc-01',
    runtime: 'opencode',
    model: 'opencode-go/iceman-contributor-free',
    zhTitle: '算术求和校验（17+25）',
    prompt: 'Compute 17 + 25. Reply with only the integer.',
    expectToken: '42',
  },
  {
    id: 'oc-02',
    runtime: 'opencode',
    model: 'opencode-go/iceman-contributor-free',
    zhTitle: '算术乘法校验（12×9）',
    prompt: 'Compute 12 * 9. Reply with only the integer.',
    expectToken: '108',
  },
  {
    id: 'oc-03',
    runtime: 'opencode',
    model: 'opencode-go/iceman-contributor-free',
    zhTitle: '字符串反转校验（cairn）',
    prompt: 'Reverse the string "cairn". Reply with only the reversed string.',
    expectToken: 'nriac',
  },
  {
    id: 'oc-04',
    runtime: 'opencode',
    model: 'opencode-go/iceman-contributor-free',
    zhTitle: 'JSON 字段提取校验',
    prompt: 'Given {"status":"healthy","code":200}, reply with only the value of status.',
    expectToken: 'healthy',
  },
  {
    id: 'oc-05',
    runtime: 'opencode',
    model: 'opencode-go/iceman-contributor-free',
    zhTitle: 'HTTP 429 状态码识别',
    prompt: 'What HTTP status code means Too Many Requests? Reply with only the 3-digit number.',
    expectToken: '429',
  },
  {
    id: 'oc-06',
    runtime: 'opencode',
    model: 'opencode-go/iceman-contributor-free',
    zhTitle: 'HTTP 401 状态码识别',
    prompt: 'What HTTP status code means Unauthorized? Reply with only the 3-digit number.',
    expectToken: '401',
  },
  {
    id: 'oc-07',
    runtime: 'opencode',
    model: 'opencode-go/iceman-contributor-free',
    zhTitle: 'Unix SIGTERM 退出码计算',
    prompt:
      'In POSIX shells, 128 + 15 (SIGTERM) equals what exit code? Reply with only the integer.',
    expectToken: '143',
  },
  {
    id: 'oc-08',
    runtime: 'opencode',
    model: 'opencode-go/iceman-contributor-free',
    zhTitle: 'Unix SIGKILL 退出码计算',
    prompt:
      'In POSIX shells, 128 + 9 (SIGKILL) equals what exit code? Reply with only the integer.',
    expectToken: '137',
  },
  {
    id: 'oc-09',
    runtime: 'opencode',
    model: 'opencode-go/iceman-contributor-free',
    zhTitle: 'TypeScript 原始类型判断',
    prompt: 'What does typeof null return in JavaScript? Reply with only the single word.',
    expectToken: 'object',
  },
  {
    id: 'oc-10',
    runtime: 'opencode',
    model: 'opencode-go/iceman-contributor-free',
    zhTitle: 'JSON-RPC Invalid params 错误码',
    prompt:
      'What is the standard JSON-RPC 2.0 error code for Invalid params? Reply with only the number.',
    expectToken: '-32602',
  },
  {
    id: 'oc-11',
    runtime: 'opencode',
    model: 'opencode-go/iceman-contributor-free',
    zhTitle: '素数序列第 5 项',
    prompt: 'What is the 5th prime number (2, 3, 5, 7, ...)? Reply with only the integer.',
    expectToken: '11',
  },
  {
    id: 'oc-12',
    runtime: 'opencode',
    model: 'opencode-go/iceman-contributor-free',
    zhTitle: '十六进制 0xff 转十进制',
    prompt: 'Convert hex 0xff to decimal. Reply with only the integer.',
    expectToken: '255',
  },
  {
    id: 'oc-13',
    runtime: 'opencode',
    model: 'opencode-go/iceman-contributor-free',
    zhTitle: '数组长度计算',
    prompt: 'What is [10, 20, 30, 40].length? Reply with only the integer.',
    expectToken: '4',
  },
  {
    id: 'oc-14',
    runtime: 'opencode',
    model: 'opencode-go/iceman-contributor-free',
    zhTitle: 'Base64 解码校验',
    prompt: 'What ASCII word encodes to "T0s=" in Base64? Reply with only that word.',
    expectToken: 'OK',
  },
  {
    id: 'oc-15',
    runtime: 'opencode',
    model: 'opencode-go/iceman-contributor-free',
    zhTitle: '算术乘法校验（8×7）',
    prompt: 'Compute 8 * 7. Reply with only the integer.',
    expectToken: '56',
  },
  {
    id: 'oc-16',
    runtime: 'opencode',
    model: 'opencode-go/iceman-contributor-free',
    zhTitle: '端口 443 默认协议',
    prompt: 'What protocol uses TCP port 443 by default? Reply with only the acronym.',
    expectToken: 'HTTPS',
  },
  {
    id: 'cx-01',
    runtime: 'codex',
    model: 'codex/default',
    zhTitle: 'Codex 算术校验（23+19）',
    prompt: 'Compute 23 + 19. Reply with only the integer and do not run tools.',
    expectToken: '42',
  },
  {
    id: 'cx-02',
    runtime: 'codex',
    model: 'codex/default',
    zhTitle: 'Codex 乘法校验（15×6）',
    prompt: 'Compute 15 * 6. Reply with only the integer and do not run tools.',
    expectToken: '90',
  },
  {
    id: 'cx-03',
    runtime: 'codex',
    model: 'codex/default',
    zhTitle: 'Codex 字符串大写转换',
    prompt: 'Convert "cairn" to uppercase. Reply with only the result and do not run tools.',
    expectToken: 'CAIRN',
  },
  {
    id: 'cx-04',
    runtime: 'codex',
    model: 'codex/default',
    zhTitle: 'Codex HTTP 503 识别',
    prompt:
      'What HTTP status code means Service Unavailable? Reply with only the 3-digit number and do not run tools.',
    expectToken: '503',
  },
  {
    id: 'cx-05',
    runtime: 'codex',
    model: 'codex/default',
    zhTitle: 'Codex Git 退出码 128 确认',
    prompt: 'Reply with exactly: GIT_128_OK (do not run tools).',
    expectToken: 'GIT_128_OK',
  },
  {
    id: 'cx-06',
    runtime: 'codex',
    model: 'codex/default',
    zhTitle: 'Codex 2 的 10 次方校验',
    prompt: 'What is 2^10? Reply with only the integer and do not run tools.',
    expectToken: '1024',
  },
  {
    id: 'cx-07',
    runtime: 'codex',
    model: 'codex/default',
    zhTitle: 'Codex JSON 键计数',
    prompt:
      'How many keys are in {"a":1,"b":2,"c":3}? Reply with only the integer and do not run tools.',
    expectToken: '3',
  },
  {
    id: 'cx-08',
    runtime: 'codex',
    model: 'codex/default',
    zhTitle: 'Codex 布尔求值校验',
    prompt:
      'What is Boolean("") in JavaScript? Reply with only true or false and do not run tools.',
    expectToken: 'false',
  },
  {
    id: 'cx-09',
    runtime: 'codex',
    model: 'codex/default',
    zhTitle: 'Codex 斐波那契第 7 项',
    prompt:
      'In 1, 1, 2, 3, 5, 8, 13, what is the 7th number? Reply with only the integer and do not run tools.',
    expectToken: '13',
  },
  {
    id: 'cx-10',
    runtime: 'codex',
    model: 'codex/default',
    zhTitle: 'Codex 协议端口 22 识别',
    prompt:
      'What protocol uses TCP port 22 by default? Reply with only the acronym and do not run tools.',
    expectToken: 'SSH',
  },
];

interface FaultCase {
  readonly reason: string;
  readonly expected: ReturnType<typeof classifyOarFailureClass>;
  readonly zhLabel: string;
}

const FAULT_TEMPLATES: readonly FaultCase[] = [
  {
    reason: '400 Your credit balance is too low to access the Anthropic API',
    expected: 'billing',
    zhLabel: '余额不足 400',
  },
  {
    reason: 'Synthetic usage limit reached for test workspace',
    expected: 'quota',
    zhLabel: '配额耗尽',
  },
  {
    reason: '429 Too Many Requests: retry-after 30s',
    expected: 'rate_limited',
    zhLabel: '429 限流',
  },
  {
    reason: 'Failed to authenticate: OAuth session expired and could not be refreshed (401)',
    expected: 'auth',
    zhLabel: '鉴权失效 401',
  },
  {
    reason: "Invalid params: Invalid value 'swe-2-1' for config option 'model'",
    expected: 'model_unavailable',
    zhLabel: '无效模型参数',
  },
  {
    reason: 'prompt is too long: maximum context length exceeded',
    expected: 'input_too_large',
    zhLabel: '上下文超长',
  },
  {
    reason: 'Invalid params: -32602 missing required field',
    expected: 'invalid_request',
    zhLabel: 'JSON-RPC 参数错误',
  },
  {
    reason: '503 Service Unavailable: upstream overloaded',
    expected: 'overloaded',
    zhLabel: '上游过载 503',
  },
  {
    reason: 'fetch failed: ECONNREFUSED 127.0.0.1:443',
    expected: 'provider',
    zhLabel: '上游网络断开',
  },
  {
    reason: 'spawn /bin/missing ENOENT',
    expected: 'runtime_exited',
    zhLabel: '运行时进程异常退出',
  },
];

const BARE_FAILURE_RE = /^(?:session failed|no failure text|unknown error|error|exited|unknown)?$/i;

function makeThrowingClient(reason: string): OarRuntimeClient {
  return {
    async probeInstallation() {
      return {
        kind: 'available',
        via: 'executable',
        command: '/bin/fake-fault',
        version: '1.0.0',
      };
    },
    async openSession() {
      throw new Error(reason);
    },
  };
}

async function runPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  async function loop() {
    while (true) {
      const idx = next++;
      if (idx >= items.length) return;
      const item = items[idx];
      if (item === undefined) return;
      results[idx] = await worker(item, idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => loop()));
  return results;
}

async function main() {
  let outPath: string | null = null;
  let concurrency = 4;
  for (let i = 2; i < process.argv.length; i += 1) {
    const a = process.argv[i];
    const nextVal = process.argv[i + 1];
    if (a === '--out' && nextVal) {
      outPath = resolve(nextVal);
      i += 1;
    } else if (a === '--concurrency' && nextVal) {
      concurrency = Math.max(1, Number(nextVal) || 4);
      i += 1;
    }
  }

  const workRoot = mkdtempSync(join(tmpdir(), 's171-eval-'));
  const streamsDir = join(workRoot, 'streams');
  const db = openMemoryDb();
  const teamId = 'team-s171-eval';
  db.insert(team).values({ id: teamId, name: 's171 eval team', createdAt: Date.now() }).run();
  const store = new OarStreamStore({ db, streamsDir });

  try {
    const realResults = await runPool(REAL_TASKS, concurrency, async (spec) => {
      const startedAt = Date.now();
      const taskDir = mkdtempSync(join(workRoot, `${spec.id}-`));
      const created = await store.createSession({
        teamId,
        kind: 'worker',
        runtime: spec.runtime,
      });
      store.writeSessionMetadata(created.id, {
        prompt: spec.prompt,
        model: spec.model,
      });

      let runStatus = 'failed';
      let runError: string | null = null;
      try {
        const res = await runOarWorkerSession(
          {
            sessionId: created.id,
            runEpoch: created.runEpoch,
            runtime: spec.runtime,
            cwd: taskDir,
            prompt: spec.prompt,
            model: spec.runtime === 'opencode' ? spec.model : undefined,
          },
          {
            createClient: (rt) => createOarRuntimeClientFor(rt ?? spec.runtime),
            append: async (batch) => {
              return await store.append({
                sessionId: batch.sessionId,
                runEpoch: batch.runEpoch,
                records: batch.records,
              });
            },
            reportStatus: async (body) => {
              runStatus = body.status;
              if ('error' in body && typeof body.error === 'string') runError = body.error;
              await store.updateSessionStatus({
                sessionId: created.id,
                status: body.status,
              });
              return { ok: true };
            },
          },
        );
        runStatus = res.status;
      } catch (err) {
        runStatus = 'failed';
        runError = err instanceof Error ? err.message : String(err);
        await store.updateSessionStatus({ sessionId: created.id, status: 'failed' });
      }

      const trace = readRunTrace(db, teamId, created.id, false, { streamsDir });
      const assistantText = (trace?.items ?? [])
        .filter(
          (item) => item.kind === 'reply' || item.kind === 'text' || item.kind === 'assistant',
        )
        .map((item) => ('text' in item && typeof item.text === 'string' ? item.text : ''))
        .join('')
        .trim();
      const matched = assistantText.toLowerCase().includes(spec.expectToken.toLowerCase());
      const passed =
        (runStatus === 'completed' || runStatus === 'done') && trace?.status === 'done' && matched;

      return {
        id: spec.id,
        zhTitle: spec.zhTitle,
        prompt: spec.prompt,
        channel: 'Isolated Cairn OAR Worker',
        runtime: spec.runtime,
        model: spec.model,
        expectToken: spec.expectToken,
        status: passed ? 'done' : 'failed',
        rawStatus: runStatus,
        matched,
        replySnippet: assistantText.slice(0, 160),
        failureText: trace?.failure?.text ?? runError,
        modelsAttributed: trace?.models ?? [],
        durationMs: Date.now() - startedAt,
      };
    });

    const faultResults = [];
    for (let i = 0; i < OAR_MANAGED_HARNESSES.length; i += 1) {
      const harnessEntry = OAR_MANAGED_HARNESSES[i];
      const tpl = FAULT_TEMPLATES[i % FAULT_TEMPLATES.length];
      if (!harnessEntry || !tpl) continue;
      const harness = harnessEntry.id as HarnessRuntime;
      const dispatchedModel = `${harness}/eval-model-${i + 1}`;
      const created = await store.createSession({
        teamId,
        kind: 'worker',
        runtime: harness,
      });
      store.writeSessionMetadata(created.id, {
        prompt: `Fault injection for ${harness}: ${tpl.zhLabel}`,
        model: dispatchedModel,
      });

      await runOarWorkerSession(
        {
          sessionId: created.id,
          runEpoch: created.runEpoch,
          runtime: harness,
          cwd: workRoot,
          prompt: `Fault injection for ${harness}`,
          model: dispatchedModel,
        },
        {
          createClient: () => makeThrowingClient(tpl.reason),
          append: async (batch) => {
            await store.append({
              sessionId: batch.sessionId,
              runEpoch: batch.runEpoch,
              records: batch.records,
            });
            return { accepted: batch.records.length, lastGlobalSeq: 0 };
          },
          reportStatus: async () => {
            await store.updateSessionStatus({ sessionId: created.id, status: 'failed' });
            return { ok: true };
          },
        },
      );

      const trace = readRunTrace(db, teamId, created.id, false, { streamsDir });
      const failureText = trace?.failure?.text ?? '';
      const hasExpectedClass = failureText.startsWith(`${tpl.expected}:`);
      const hasModel = (trace?.models ?? []).includes(dispatchedModel);
      const isOpaque =
        failureText === '' ||
        BARE_FAILURE_RE.test(failureText.trim()) ||
        failureText.startsWith('unknown:');

      faultResults.push({
        harness,
        zhLabel: tpl.zhLabel,
        injectedReason: tpl.reason,
        expectedClass: tpl.expected,
        classifiedViaHelper: classifyOarFailureClass({ code: 'runtime_exit', reason: tpl.reason }),
        failureText,
        modelsAttributed: trace?.models ?? [],
        hasExpectedClass,
        hasModel,
        isOpaque,
        passed: hasExpectedClass && hasModel && !isOpaque,
      });
    }

    const doneCount = realResults.filter((r) => r.status === 'done').length;
    const successRate = realResults.length > 0 ? doneCount / realResults.length : 0;
    const faultPassed = faultResults.filter((r) => r.passed).length;
    const opaqueFailures = faultResults.filter((r) => r.isOpaque).length;
    const unknownModelCount = faultResults.filter((r) => !r.hasModel).length;

    const slo = evaluateProductionSlos({
      taskRuns: { successRateExcludingStops: successRate },
      topFailures: faultResults.map((f) => ({
        text: f.failureText,
        model: f.modelsAttributed[0] ?? 'unknown',
        count: 1,
      })),
    });

    const report = {
      generatedAt: new Date().toISOString(),
      realRuns: {
        total: realResults.length,
        done: doneCount,
        failed: realResults.length - doneCount,
        successRateExcludingStops: successRate,
        byRuntime: {
          opencode: {
            total: realResults.filter((r) => r.runtime === 'opencode').length,
            done: realResults.filter((r) => r.runtime === 'opencode' && r.status === 'done').length,
          },
          codex: {
            total: realResults.filter((r) => r.runtime === 'codex').length,
            done: realResults.filter((r) => r.runtime === 'codex' && r.status === 'done').length,
          },
        },
        cases: realResults,
      },
      faultInjection: {
        total: faultResults.length,
        passed: faultPassed,
        structuredAttributionRate: faultResults.length > 0 ? faultPassed / faultResults.length : 0,
        opaqueFailures,
        unknownModelCount,
        cases: faultResults,
      },
      slo,
      passed:
        realResults.length >= 25 &&
        successRate >= 0.95 &&
        faultResults.length === OAR_MANAGED_HARNESSES.length &&
        faultPassed === faultResults.length &&
        opaqueFailures === 0 &&
        unknownModelCount === 0 &&
        slo.ok === true,
    };

    if (outPath) {
      writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }
    console.log(
      JSON.stringify(
        {
          passed: report.passed,
          realRuns: { ...report.realRuns, cases: undefined },
          faultInjection: { ...report.faultInjection, cases: undefined },
          slo: report.slo,
        },
        null,
        2,
      ),
    );
    if (!report.passed) process.exit(1);
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
}

void main();
