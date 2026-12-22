import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type OarWorkerShipSpec, redactSecrets } from '@cairn/shared';
import { runGitOk } from '../git.js';

export interface ActiveWorkspaceShipContext {
  readonly spec: OarWorkerShipSpec;
  readonly beforeRefs: ReadonlyMap<string, string>;
  readonly startedAt: number;
}

const SHIP_OUTCOME_FILE = 'cairn-ship-outcome.json';

const SHIP_DETAIL_TAIL_CHARS = 1200;

const INTERRUPTED_SHIP_DETAIL = '合并指令被中断：它的进程已经退出，没有留下退出码。';

const NO_SHIP_OUTCOME_DETAIL =
  '没有找到合并指令的执行结果：指令没有被运行，或运行的脚本没有留下退出码。';

export interface CustomShipOutcome {
  readonly exitCode: number | null;
  readonly at: number;
  readonly tail: string;
}

type CustomShipRecord =
  | { readonly kind: 'running'; readonly pid: number; readonly at: number }
  | { readonly kind: 'finished'; readonly outcome: CustomShipOutcome };

const SHIP_SETTLE_POLL_MS = 1_000;

const SHIP_SETTLE_TIMEOUT_MS = 30 * 60_000;

interface SettleCustomShipOptions {
  readonly pollMs?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly isAlive?: (pid: number) => boolean;
  readonly readRecord?: () => Promise<CustomShipRecord | null>;
}

async function readCustomShipRecord(
  cwd: string,
  startedAt: number,
): Promise<CustomShipRecord | null> {
  let record: { exitCode?: unknown; at?: unknown; tail?: unknown; state?: unknown; pid?: unknown };
  try {
    const gitDir = await runGitOk(['rev-parse', '--absolute-git-dir'], { cwd });
    record = JSON.parse(readFileSync(join(gitDir.trim(), SHIP_OUTCOME_FILE), 'utf8'));
  } catch {
    return null;
  }
  if (typeof record.at !== 'number' || record.at < startedAt) return null;
  if (record.state === 'running' && typeof record.pid === 'number') {
    return { kind: 'running', pid: record.pid, at: record.at };
  }
  if (typeof record.exitCode !== 'number') return null;
  const tail = String(
    redactSecrets(typeof record.tail === 'string' ? record.tail.trim() : '').value,
  ).slice(-SHIP_DETAIL_TAIL_CHARS);
  return { kind: 'finished', outcome: { exitCode: record.exitCode, at: record.at, tail } };
}

function isZombieProcess(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = stat.lastIndexOf(')');
    if (closeParen === -1) return false;
    return stat.slice(closeParen + 2, closeParen + 3) === 'Z';
  } catch {
    return false;
  }
}

export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  return !isZombieProcess(pid);
}

function waitForSettlePoll(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function readCustomShipOutcome(
  cwd: string,
  startedAt: number,
): Promise<CustomShipOutcome | null> {
  const record = await readCustomShipRecord(cwd, startedAt);
  return record?.kind === 'finished' ? record.outcome : null;
}

export async function settleCustomShipOutcome(
  cwd: string,
  startedAt: number,
  options: SettleCustomShipOptions = {},
): Promise<CustomShipOutcome | null> {
  const pollMs = options.pollMs ?? SHIP_SETTLE_POLL_MS;
  const timeoutMs = options.timeoutMs ?? SHIP_SETTLE_TIMEOUT_MS;
  const signal = options.signal;
  const isAlive = options.isAlive ?? processAlive;
  const readRecord = options.readRecord ?? (() => readCustomShipRecord(cwd, startedAt));
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const record = await readRecord();
    if (record === null) return null;
    if (record.kind === 'finished') return record.outcome;
    if (!isAlive(record.pid) || signal?.aborted || Date.now() >= deadline) {
      const finalRecord = await readRecord();
      if (finalRecord?.kind === 'finished') return finalRecord.outcome;
      return { exitCode: null, at: record.at, tail: '' };
    }
    await waitForSettlePoll(Math.min(pollMs, Math.max(0, deadline - Date.now())), signal);
  }
}

export function formatCustomShipDetail(outcome: CustomShipOutcome | null): string {
  if (outcome === null) return NO_SHIP_OUTCOME_DETAIL;
  if (outcome.exitCode === null) return INTERRUPTED_SHIP_DETAIL;
  const head =
    outcome.exitCode === 0
      ? '合并指令退出码 0，但远端目标分支没有变化'
      : `合并指令退出码 ${outcome.exitCode}`;
  return outcome.tail === '' ? head : `${head}：\n${outcome.tail}`;
}

export async function customShipDetail(cwd: string, startedAt: number): Promise<string> {
  return formatCustomShipDetail(await readCustomShipOutcome(cwd, startedAt));
}
