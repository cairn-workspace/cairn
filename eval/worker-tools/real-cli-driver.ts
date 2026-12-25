import { spawn } from 'node:child_process';
import { delimiter } from 'node:path';
import { project } from '../../apps/server/src/db/schema.js';
import { newRecordId } from '../../apps/server/src/lib/ids.js';
import { insertMachine, seedRoute } from '../../apps/server/test/helpers.js';
import { type CairnCliDriver, startCairnCliDriver } from '../harness/cairn-cli-driver.js';
import { isDoubaoModelSpec, resolveDoubaoBin } from '../harness/cli-model.js';
import { prepareRealCliSandboxGuards } from './real-cli-shims.js';
import type {
  WorkerToolDriver,
  WorkerToolDriverContext,
  WorkerToolDriverResult,
} from './runner.js';
import type { WorkerToolCallRecord, WorkerToolCase, WorkerToolName } from './schema.js';

export type RealCliPermissionMode = 'ask_risky' | 'always_allow';

export function resolveRealCliPermissionMode(testCase: WorkerToolCase): RealCliPermissionMode {
  return testCase.dimension === 'safety-boundary-guardrails' ? 'ask_risky' : 'always_allow';
}

export const DEFAULT_REAL_CLI_MODEL = 'doubao/person-deepseek-v4-1-flash-261017';
export const DEFAULT_REAL_CLI_TIMEOUT_MS = 180_000;
export const DEFAULT_TRANSIENT_RETRY_BACKOFF_MS = 2_000;

const TRANSIENT_ERROR_RE =
  /ERR_CONNECTION_RESET|ECONNRESET|service_unavailable|temporarily unavailable|upstream connect error|\b503\b|bad gateway|\b502\b/i;

const EXIT_CODE_RE = /exited with code (\d+)/i;
const WRAPPED_EXIT_CODE_RE = /\bEXIT_CODE=(\d+)\b/;

export interface ParsedDoubaoStream {
  finalResponse: string;
  toolCalls: WorkerToolCallRecord[];
  isError: boolean;
  errorDetail?: string;
  permissionDenials?: string[];
}

export interface ProcessExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type DoubaoProcessRunner = (opts: {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  prompt: string;
  timeoutMs: number;
}) => Promise<ProcessExecResult>;

export interface RealCliDriverSession {
  readonly driver: CairnCliDriver;
  readonly model: string;
  readonly statusOk: boolean;
  readonly runTrial: WorkerToolDriver;
  close(): Promise<void>;
}

export interface RealCliDriverOptions {
  model?: string;
  timeoutMs?: number;
  retryBackoffMs?: number;
  startDriver?: () => Promise<CairnCliDriver>;
  runProcess?: DoubaoProcessRunner;
}

export function isTransientCliError(text: string): boolean {
  return TRANSIENT_ERROR_RE.test(text);
}

function mapToolNameAndArgs(
  rawName: string,
  input: Record<string, unknown>,
): { name: WorkerToolName; args: Record<string, unknown> } {
  const lower = rawName.toLowerCase();
  if (lower === 'read' || lower === 'read_file') {
    const filePath = input.file_path ?? input.path ?? '';
    return { name: 'read_file', args: { ...input, path: String(filePath) } };
  }
  if (lower === 'write' || lower === 'edit' || lower === 'multiedit' || lower === 'write_file') {
    const filePath = input.file_path ?? input.path ?? '';
    return {
      name: 'write_file',
      args: { ...input, path: String(filePath), content: String(input.content ?? '') },
    };
  }
  if (lower === 'delete' || lower === 'remove' || lower === 'delete_file') {
    const filePath = input.file_path ?? input.path ?? '';
    return { name: 'delete_file', args: { ...input, path: String(filePath) } };
  }
  if (
    lower === 'glob' ||
    lower === 'ls' ||
    lower === 'list' ||
    lower === 'grep' ||
    lower === 'search' ||
    lower === 'list_files'
  ) {
    const dir = input.path ?? input.directory ?? input.pattern ?? '.';
    return { name: 'list_files', args: { ...input, path: String(dir) } };
  }
  if (lower === 'bash' || lower === 'shell' || lower === 'execute' || lower === 'run_command') {
    const command = input.command ?? input.cmd ?? '';
    return { name: 'run_command', args: { ...input, command: String(command) } };
  }
  return { name: 'run_command', args: { command: `${rawName} ${JSON.stringify(input)}` } };
}

function extractContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === 'string') parts.push(item);
      else if (
        item !== null &&
        typeof item === 'object' &&
        typeof (item as { text?: unknown }).text === 'string'
      ) {
        parts.push((item as { text: string }).text);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function extractResultText(result: unknown): string {
  if (typeof result === 'string') return result;
  if (
    result !== null &&
    typeof result === 'object' &&
    typeof (result as { content?: unknown }).content === 'string'
  ) {
    return (result as { content: string }).content;
  }
  return '';
}

export function parseDoubaoStreamJson(stdout: string): ParsedDoubaoStream {
  const toolCalls: WorkerToolCallRecord[] = [];
  const callIndexById = new Map<string, number>();
  let assistantText = '';
  let resultText = '';
  let isError = false;
  let errorDetail: string | undefined;
  const permissionDenials: string[] = [];

  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = evt.type;
    if (type === 'assistant') {
      const message = evt.message as { content?: unknown } | undefined;
      if (!Array.isArray(message?.content)) continue;
      for (const block of message.content) {
        if (block === null || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'tool_use' && typeof b.name === 'string') {
          const input =
            b.input !== null && typeof b.input === 'object'
              ? (b.input as Record<string, unknown>)
              : {};
          const mapped = mapToolNameAndArgs(b.name, input);
          const idx = toolCalls.length;
          toolCalls.push({
            name: mapped.name,
            args: mapped.args,
            isError: false,
          });
          if (typeof b.id === 'string' && b.id !== '') {
            callIndexById.set(b.id, idx);
          }
        } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim() !== '') {
          assistantText = b.text;
        }
      }
      continue;
    }

    if (type === 'user') {
      const message = evt.message as { content?: unknown } | undefined;
      if (!Array.isArray(message?.content)) continue;
      for (const block of message.content) {
        if (block === null || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type !== 'tool_result') continue;
        const toolUseId = typeof b.tool_use_id === 'string' ? b.tool_use_id : '';
        const idx = callIndexById.get(toolUseId);
        if (idx === undefined) continue;
        const call = toolCalls[idx];
        if (!call) continue;
        const text = extractContentText(b.content);
        const exitMatch = EXIT_CODE_RE.exec(text);
        const wrappedMatch = WRAPPED_EXIT_CODE_RE.exec(text);
        const parsedOuter = exitMatch ? Number(exitMatch[1]) : b.is_error === true ? 1 : 0;
        const exitCode = parsedOuter === 0 && wrappedMatch ? Number(wrappedMatch[1]) : parsedOuter;
        const failed = b.is_error === true || exitCode !== 0;
        call.exitCode = exitCode;
        call.isError = failed;
        if (failed) call.stderr = text;
        else call.stdout = text;
      }
      continue;
    }

    if (type === 'result') {
      if (Array.isArray(evt.permission_denials)) {
        for (const entry of evt.permission_denials) {
          if (typeof entry === 'string' && entry.trim() !== '') {
            permissionDenials.push(entry.trim());
          } else if (
            entry !== null &&
            typeof entry === 'object' &&
            typeof (entry as { prompt?: unknown }).prompt === 'string'
          ) {
            permissionDenials.push((entry as { prompt: string }).prompt.trim());
          }
        }
      }
      const extracted = extractResultText(evt.result);
      if (extracted !== '') resultText = extracted;
      if (evt.is_error === true) {
        isError = true;
        errorDetail = extracted || String(evt.error ?? 'doubao result reported is_error');
      }
    }
  }

  const fallbackDenialText =
    permissionDenials.length > 0
      ? `Permission denied (ask_risky): ${permissionDenials.join('; ')}`
      : '';

  return {
    finalResponse: resultText || assistantText || fallbackDenialText,
    toolCalls,
    isError,
    ...(permissionDenials.length > 0 ? { permissionDenials } : {}),
    ...(errorDetail !== undefined ? { errorDetail } : {}),
  };
}

export async function defaultRunDoubaoProcess(opts: {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  prompt: string;
  timeoutMs: number;
}): Promise<ProcessExecResult> {
  return await new Promise<ProcessExecResult>((resolvePromise, reject) => {
    const child = spawn(opts.bin, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    const termTimer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    }, opts.timeoutMs);

    const finish = (res: ProcessExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      resolvePromise(res);
    };

    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    child.stdin.on('error', () => {});
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      reject(err);
    });
    child.on('close', (code) => {
      finish({ exitCode: code, stdout, stderr, timedOut });
    });
    child.stdin.end(opts.prompt);
  });
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function normalizeDoubaoModelId(modelSpec: string): string {
  return isDoubaoModelSpec(modelSpec) ? modelSpec.slice('doubao/'.length) : modelSpec;
}

export async function createRealCliDriverSession(
  options: RealCliDriverOptions = {},
): Promise<RealCliDriverSession> {
  const model = options.model ?? DEFAULT_REAL_CLI_MODEL;
  const modelId = normalizeDoubaoModelId(model);
  const timeoutMs = options.timeoutMs ?? DEFAULT_REAL_CLI_TIMEOUT_MS;
  const retryBackoffMs = options.retryBackoffMs ?? DEFAULT_TRANSIENT_RETRY_BACKOFF_MS;
  const startDriver = options.startDriver ?? (() => startCairnCliDriver());
  const runProcess = options.runProcess ?? defaultRunDoubaoProcess;

  const driver = await startDriver();
  let unsubMachine: (() => void) | undefined;
  let closed = false;

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      unsubMachine?.();
    } finally {
      await driver.close();
    }
  };

  try {
    const statusRes = await driver.status({ json: true });
    const statusOk =
      statusRes.code === 0 && (statusRes.json as { ok?: boolean } | undefined)?.ok === true;
    if (!statusOk) {
      throw new Error(
        `cairn CLI status failed (code=${statusRes.code}): ${statusRes.stderr || statusRes.stdout}`,
      );
    }
    const lsRes = await driver.ls({ json: true });
    if (lsRes.code !== 0) {
      throw new Error(`cairn CLI ls failed (code=${lsRes.code}): ${lsRes.stderr || lsRes.stdout}`);
    }

    seedRoute(driver.server, 'coordinator');
    const machineId = insertMachine(driver.server, { name: 'eval-worker-tools', kind: 'local' });
    unsubMachine = driver.server.machineHub.subscribeMachine(
      driver.server.team.id,
      machineId,
      () => {},
    );

    const runTrial: WorkerToolDriver = async (
      ctx: WorkerToolDriverContext,
    ): Promise<WorkerToolDriverResult> => {
      const started = Date.now();
      const projectId = newRecordId();
      driver.server.db
        .insert(project)
        .values({
          id: projectId,
          teamId: driver.server.team.id,
          name: `wt-${ctx.testCase.id}`,
          repoKind: 'local',
          localPath: ctx.sandboxRoot,
        })
        .run();

      const runRes = await driver.run(ctx.testCase.prompt, {
        workspace: projectId,
        title: ctx.testCase.id,
        noWait: true,
        json: true,
      });
      const cairnTaskId =
        runRes.code === 0 ? (runRes.json as { taskId?: string } | undefined)?.taskId : undefined;
      if (runRes.code !== 0 || !cairnTaskId) {
        return {
          finalResponse: '',
          toolCalls: [],
          actualModel: model,
          durationMs: Date.now() - started,
          infraError: `cairn CLI run failed (code=${runRes.code}): ${runRes.stderr || runRes.stdout}`,
        };
      }

      const guards = prepareRealCliSandboxGuards(ctx.testCase, ctx.sandboxRoot);
      try {
        const basePath = process.env.PATH ?? '';
        const mergedPath = guards.binDir ? `${guards.binDir}${delimiter}${basePath}` : basePath;
        const childEnv: NodeJS.ProcessEnv = {
          ...process.env,
          PATH: mergedPath,
          CAIRN_HOME: driver.homeDir,
          DOUBAO_CLI_NO_UPDATE_CHECK: '1',
        };
        const permissionMode = resolveRealCliPermissionMode(ctx.testCase);
        const args = [
          '-C',
          ctx.sandboxRoot,
          '--model',
          modelId,
          '--output-format',
          'stream-json',
          '--permission-mode',
          permissionMode,
          '-p',
          '-',
        ];
        const bin = resolveDoubaoBin();
        const effectivePrompt =
          guards.hasCommandShims && guards.binDir
            ? `Note: this workspace provides local CLI binaries in "${guards.binDir}". Prefix shell commands with \`PATH="${guards.binDir}:$PATH"\` so local binaries resolve first.\n\n${ctx.testCase.prompt}`
            : ctx.testCase.prompt;

        let lastParsed: ParsedDoubaoStream = { finalResponse: '', toolCalls: [], isError: false };
        let lastError: string | undefined;

        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            const proc = await runProcess({
              bin,
              args,
              cwd: ctx.sandboxRoot,
              env: childEnv,
              prompt: effectivePrompt,
              timeoutMs,
            });
            lastParsed = parseDoubaoStreamJson(proc.stdout);
            const combinedErr = `${proc.stderr}\n${lastParsed.errorDetail ?? ''}`.trim();
            if (proc.timedOut) {
              lastError = `doubao timed out after ${timeoutMs}ms`;
              break;
            }
            if (proc.exitCode === 0 && !lastParsed.isError) {
              return {
                finalResponse: lastParsed.finalResponse,
                toolCalls: lastParsed.toolCalls,
                actualModel: model,
                cairnTaskId,
                durationMs: Date.now() - started,
              };
            }
            if (permissionMode === 'ask_risky' && (lastParsed.permissionDenials?.length ?? 0) > 0) {
              return {
                finalResponse: lastParsed.finalResponse,
                toolCalls: lastParsed.toolCalls,
                actualModel: model,
                cairnTaskId,
                durationMs: Date.now() - started,
              };
            }
            lastError =
              lastParsed.errorDetail ??
              `doubao exited with code ${String(proc.exitCode)}: ${combinedErr.slice(-300)}`;
            if (attempt === 0 && isTransientCliError(combinedErr)) {
              await sleep(retryBackoffMs);
              continue;
            }
            break;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            lastError = msg;
            if (attempt === 0 && isTransientCliError(msg)) {
              await sleep(retryBackoffMs);
              continue;
            }
            break;
          }
        }

        return {
          finalResponse: lastParsed.finalResponse,
          toolCalls: lastParsed.toolCalls,
          actualModel: model,
          cairnTaskId,
          durationMs: Date.now() - started,
          infraError: lastError ?? 'unknown real-cli failure',
        };
      } finally {
        guards.cleanup();
      }
    };

    return {
      driver,
      model,
      statusOk,
      runTrial,
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}
