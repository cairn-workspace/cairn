import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { latestGitReceipt } from '@cairn/shared';
import { asc, eq, inArray } from 'drizzle-orm';
import {
  chiefMessage,
  coordinatorInput,
  oarSessionFollowup,
  project,
  session as sessionTable,
} from '../../apps/server/src/db/schema.js';
import { oarStreamStoreOf } from '../../apps/server/src/services/oar-worker-dispatch-context.js';
import { req } from '../../apps/server/test/helpers.js';
import { COORDINATOR_MODEL_ENV } from '../self-use/classify.js';
import { renderOfflineSetupScript } from '../self-use/code-task.js';
import { attachDaemon, openStack, priceCalls } from '../self-use/harness.js';

export function resolveBridgeApiKey(model: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromAnthropic = env.SELF_USE_ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_API_KEY?.trim();
  const fromOpenCode = env.OPENCODE_API_KEY?.trim();
  const isOpenCode = model.startsWith('opencode') || /iceman|deepseek|free/i.test(model);

  if (!isOpenCode && fromAnthropic) return fromAnthropic;
  if (isOpenCode && fromOpenCode) return fromOpenCode;

  if (isOpenCode) {
    const dbPath = join(homedir(), '.local', 'share', 'opencode', 'opencode.db');
    if (existsSync(dbPath)) {
      try {
        const out = execFileSync(
          'sqlite3',
          [
            dbPath,
            "SELECT json_extract(value, '$.access') FROM credential WHERE integration_id = 'opencode' OR label LIKE '%opencode%' ORDER BY active DESC, time_updated DESC LIMIT 1;",
          ],
          { encoding: 'utf8', timeout: 5_000 },
        ).trim();
        if (out) return out;
      } catch {}
    }
  }

  if (fromAnthropic) return fromAnthropic;
  if (fromOpenCode) return fromOpenCode;
  throw new Error(
    `No API key found for model "${model}". Set SELF_USE_ANTHROPIC_API_KEY, OPENCODE_API_KEY, or sign in with OpenCode.`,
  );
}

function gitOut(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 15_000 }).trim();
}

const TERMINAL_OR_IDLE_WORKER =
  /^(completed|closed|done|failed|killed|stopped|succeeded|warm_idle|disposed)$/;

async function settleWorkers(
  stack: Awaited<ReturnType<typeof openStack>>,
  deadlineMs: number,
): Promise<void> {
  let idleSeenAt: number | null = null;
  while (Date.now() < deadlineMs) {
    await stack.coordinator.idle();
    const workers = stack.s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.kind, 'worker'))
      .orderBy(asc(sessionTable.createdAt))
      .all();
    const activeWorkers = workers.some((w) => !TERMINAL_OR_IDLE_WORKER.test(w.status));
    const pendingInput =
      stack.s.db
        .select({ state: coordinatorInput.state })
        .from(coordinatorInput)
        .where(eq(coordinatorInput.state, 'pending'))
        .get() !== undefined;
    const inflightFollowup =
      stack.s.db
        .select({ id: oarSessionFollowup.id })
        .from(oarSessionFollowup)
        .where(inArray(oarSessionFollowup.state, ['queued_offline', 'relayed', 'resuming']))
        .get() !== undefined;

    if (!activeWorkers && !pendingInput && !inflightFollowup) {
      idleSeenAt ??= Date.now();
      if (Date.now() - idleSeenAt >= 1_500) return;
    } else {
      idleSeenAt = null;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
}

export async function runCairnBridge(opts: {
  cwd: string;
  prompt: string;
  model: string;
  timeoutSec: number;
}): Promise<Record<string, unknown>> {
  const cwd = resolve(opts.cwd);
  const apiKey = resolveBridgeApiKey(opts.model);
  const envCopy: NodeJS.ProcessEnv = {
    ...process.env,
    [COORDINATOR_MODEL_ENV]: opts.model,
  };

  const headSha = gitOut(cwd, ['rev-parse', 'HEAD']);
  const branchName = gitOut(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const tempBranch =
    branchName === 'HEAD'
      ? `bench-base-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      : null;
  const baseBranch = tempBranch ?? branchName;
  if (tempBranch !== null) {
    execFileSync('git', ['-C', cwd, 'checkout', '-B', tempBranch, headSha], {
      encoding: 'utf8',
      timeout: 10_000,
    });
  }

  const hostRepoRoot = resolve(import.meta.dirname, '..', '..');
  const setupHookPath = join(cwd, '.agents', 'setup');
  if (existsSync(setupHookPath) && existsSync(join(hostRepoRoot, 'node_modules'))) {
    writeFileSync(setupHookPath, renderOfflineSetupScript(hostRepoRoot), 'utf8');
    chmodSync(setupHookPath, 0o755);
    const npmrcPath = join(cwd, '.npmrc');
    const existingNpmrc = existsSync(npmrcPath) ? readFileSync(npmrcPath, 'utf8') : '';
    if (!/(^|\n)verify-deps-before-run\s*=/.test(existingNpmrc)) {
      const prefix = existingNpmrc.length > 0 && !existingNpmrc.endsWith('\n') ? '\n' : '';
      writeFileSync(npmrcPath, `${existingNpmrc}${prefix}verify-deps-before-run=false\n`, 'utf8');
    }
    execFileSync('git', ['-C', cwd, 'add', '.agents/setup', '.npmrc'], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    execFileSync(
      'git',
      [
        '-C',
        cwd,
        '-c',
        'user.email=bench@cairn.local',
        '-c',
        'user.name=Cairn Bench',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-qm',
        'bench: offline setup',
      ],
      { encoding: 'utf8', timeout: 10_000 },
    );
  }

  const realToolsHome = join(homedir(), '.cairn');
  const startedAt = Date.now();
  process.stderr.write(`[cairn-bridge] opening stack model=${opts.model}\n`);
  const stack = await openStack({ apiKey }, envCopy);
  let daemon: Awaited<ReturnType<typeof attachDaemon>> | undefined;
  try {
    process.stderr.write(`[cairn-bridge] attaching daemon\n`);
    daemon = await attachDaemon(stack, { toolsHome: realToolsHome });
    process.stderr.write(`[cairn-bridge] daemon attached machineId=${daemon.machineId}\n`);
    const projRes = await req(stack.s.app, 'POST', '/api/projects', {
      name: 'cairn-bench',
      repoKind: 'local',
      localPath: cwd,
      localMachineId: daemon.machineId,
      baseBranch,
    });
    if (projRes.status >= 300) {
      throw new Error(`POST /api/projects failed (${projRes.status})`);
    }
    const projectRow = stack.s.db
      .select({ id: project.id })
      .from(project)
      .where(eq(project.name, 'cairn-bench'))
      .get();
    if (!projectRow) throw new Error('project cairn-bench missing after create');

    process.stderr.write(`[cairn-bridge] asking coordinator\n`);
    const progressTimer = setInterval(() => {
      try {
        const ws = stack.s.db
          .select({ id: sessionTable.id, status: sessionTable.status, kind: sessionTable.kind })
          .from(sessionTable)
          .all();
        const msgs = stack.s.db.select({ role: chiefMessage.role }).from(chiefMessage).all();
        process.stderr.write(
          `[cairn-bridge] tick elapsed=${Math.round((Date.now() - startedAt) / 1000)}s msgs=${msgs.length} sessions=${JSON.stringify(ws.map((w) => `${w.kind}:${w.status}`))}\n`,
        );
      } catch {}
    }, 10_000);
    let threadId = '';
    try {
      const sentRes = await req(stack.s.app, 'POST', `/api/teams/${stack.teamId}/chief/threads`, {
        content: opts.prompt,
        projectId: projectRow.id,
      });
      if (sentRes.status >= 300) {
        throw new Error(`POST chief/threads failed (${sentRes.status})`);
      }
      const sentJson = (await sentRes.json()) as { thread: { id: string } };
      threadId = sentJson.thread.id;
      await stack.coordinator.idle();
      process.stderr.write(`[cairn-bridge] coordinator replied thread=${threadId}\n`);
      const deadlineMs = startedAt + opts.timeoutSec * 1000;
      await settleWorkers(stack, deadlineMs);
      process.stderr.write(`[cairn-bridge] workers settled\n`);
    } finally {
      clearInterval(progressTimer);
    }

    const workers = stack.s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.kind, 'worker'))
      .orderBy(asc(sessionTable.createdAt))
      .all();
    const helpers = stack.s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.kind, 'helper'))
      .all();

    const primaryWorker = workers.at(-1) ?? null;
    if (primaryWorker) {
      const store = oarStreamStoreOf(stack.s.ctx);
      const records = store.readAll(primaryWorker.id);
      const receipt = latestGitReceipt(records);
      process.stderr.write(
        `[cairn-bridge] primaryWorker=${primaryWorker.id} status=${primaryWorker.status} receipt=${JSON.stringify(receipt)}\n`,
      );
      const currentHead = gitOut(cwd, ['rev-parse', 'HEAD']);
      if (receipt !== null && ((receipt.ahead ?? 0) > 0 || Boolean(receipt.headSha))) {
        const shipRes = await req(
          stack.s.app,
          'POST',
          `/api/oar/sessions/${primaryWorker.id}/ship`,
          {},
        );
        if (shipRes.status < 300) {
          const shipDeadline = Date.now() + 30_000;
          while (Date.now() < shipDeadline) {
            const row = stack.s.db
              .select({ ship: sessionTable.ship })
              .from(sessionTable)
              .where(eq(sessionTable.id, primaryWorker.id))
              .get();
            if (row?.ship?.state === 'shipped' || row?.ship?.state === 'failed') break;
            await new Promise((r) => setTimeout(r, 400));
          }
        }
      }
      if (gitOut(cwd, ['rev-parse', 'HEAD']) === currentHead) {
        const taskRef = `refs/heads/cairn/task-${primaryWorker.id}`;
        const workerDir = join(stack.homeDir, 'runner-home', 'workspaces', primaryWorker.id);
        try {
          if (existsSync(workerDir)) {
            try {
              execFileSync('git', ['-C', cwd, 'fetch', workerDir, 'HEAD'], {
                encoding: 'utf8',
                timeout: 15_000,
              });
            } catch {}
          }
          const targetSha =
            receipt?.headSha ||
            (() => {
              try {
                return gitOut(cwd, ['rev-parse', '--verify', '-q', 'FETCH_HEAD']);
              } catch {
                return gitOut(cwd, ['rev-parse', '--verify', '-q', taskRef]);
              }
            })();
          if (targetSha) {
            try {
              execFileSync('git', ['-C', cwd, 'merge', '--ff-only', targetSha], {
                encoding: 'utf8',
                timeout: 15_000,
              });
            } catch {
              execFileSync('git', ['-C', cwd, 'checkout', '-f', targetSha], {
                encoding: 'utf8',
                timeout: 15_000,
              });
            }
          }
        } catch {}
      }
    }

    const calls = await stack.tap.calls();
    const costUsd = priceCalls(calls);
    const inputTokens = calls.reduce((s, c) => s + (c.inputTokens ?? 0), 0);
    const outputTokens = calls.reduce((s, c) => s + (c.outputTokens ?? 0), 0);
    const cacheTokens = calls.reduce((s, c) => s + (c.cacheReadTokens ?? 0), 0);
    const failedWorkers = workers.filter((w) => w.status === 'failed').length;

    return {
      ok: failedWorkers === 0,
      mode: 'cairn_verify_stack',
      thread_id: threadId,
      worker_session_ids: workers.map((w) => w.id),
      worker_count: workers.length,
      helper_count: helpers.length,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_tokens: cacheTokens,
      cost_usd: Number(costUsd.toFixed(6)),
      wall_clock_sec: Number(((Date.now() - startedAt) / 1000).toFixed(3)),
      human_steps: 1,
      error: failedWorkers > 0 ? `${failedWorkers} worker(s) failed` : null,
    };
  } finally {
    await Promise.race([
      Promise.allSettled([daemon?.close(), stack.close()]),
      new Promise((r) => setTimeout(r, 4_000)),
    ]);
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      cwd: { type: 'string' },
      'prompt-file': { type: 'string' },
      model: { type: 'string', default: 'opencode-go/deepseek-v4.1-flash' },
      'timeout-sec': { type: 'string', default: '600' },
    },
    strict: true,
  });
  if (!values.cwd || !values['prompt-file']) {
    throw new Error('--cwd and --prompt-file are required');
  }
  const prompt = readFileSync(values['prompt-file'], 'utf8');
  const res = await runCairnBridge({
    cwd: values.cwd,
    prompt,
    model: values.model || 'opencode-go/deepseek-v4.1-flash',
    timeoutSec: Math.max(60, Number(values['timeout-sec']) || 600),
  });
  process.stdout.write(`${JSON.stringify(res)}\n`);
  process.exit(0);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.stack || err.message : String(err)}\n`);
    process.exit(1);
  });
}
