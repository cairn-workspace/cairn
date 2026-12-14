import { spawn } from 'node:child_process';
import { acquireEvalSlot } from './eval-slot.js';

/**
 * The approved model behind its own CLI, the way a Cairn runner starts it.
 * The harness reads the launcher from its own environment, never from a
 * candidate or a checked-in file. `launchCliAgent` sends the flags the
 * approved Doubao CLI documents; a different launcher needs its own adapter.
 */
export interface CliModel {
  command: string;
  /** Extra launcher arguments before the harness ones; tests use this to fake the CLI. */
  args?: string[];
  modelId: string;
  effort: string;
  permissionMode: string;
  timeoutMs: number;
  /** Which documented CLI shape this launcher speaks. */
  launcher?: 'doubao' | 'pi' | 'opencode';
  /** pi resolves the provider by name; the approved model lives under it. */
  provider?: string;
  /** The runner system prompt the arm starts with; a policy candidate replaces it. */
  systemPrompt?: string;
  /** Optional ceiling on streamed model turns/steps before terminating the arm. */
  maxSteps?: number;
  /** Optional ceiling on fresh (input + output) tokens before terminating the arm. */
  maxFreshTokens?: number;
}

const DEFAULT_OPENCODE_SYSTEM_PROMPT =
  "You are Cairn's runner. Work only inside this checkout. Fix the reported problem in the source, then stop. Do not ask questions and do not run the repository's full check suite.";
export const DEFAULT_OPENCODE_TIMEOUT_MS = 300_000;
export const DEFAULT_OPENCODE_MAX_STEPS = 25;
export const DEFAULT_OPENCODE_MAX_FRESH_TOKENS = 250_000;

function parseOptionalPositiveInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`eval: ${name} must be a positive integer`);
  }
  return parsed;
}

export function cliModelFromEnv(env: NodeJS.ProcessEnv = process.env): CliModel | null {
  const command = env.EVAL_ARM_CLI?.trim() ?? '';
  const modelId = (env.EVAL_ARM_MODEL_ID ?? env.EVAL_ARM_MODEL)?.trim() ?? '';
  if (command === '' || modelId === '') return null;
  const rawLauncher = env.EVAL_ARM_LAUNCHER?.trim();
  const launcher = rawLauncher === 'pi' ? 'pi' : rawLauncher === 'opencode' ? 'opencode' : 'doubao';
  const timeoutMs = Number(
    env.EVAL_ARM_TIMEOUT_MS ?? (launcher === 'opencode' ? DEFAULT_OPENCODE_TIMEOUT_MS : 180_000),
  );
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    throw new Error('eval: EVAL_ARM_TIMEOUT_MS must be a positive number of milliseconds');
  const maxSteps =
    parseOptionalPositiveInt(env.EVAL_ARM_MAX_STEPS, 'EVAL_ARM_MAX_STEPS') ??
    (launcher === 'opencode' ? DEFAULT_OPENCODE_MAX_STEPS : undefined);
  const maxFreshTokens =
    parseOptionalPositiveInt(env.EVAL_ARM_MAX_FRESH_TOKENS, 'EVAL_ARM_MAX_FRESH_TOKENS') ??
    (launcher === 'opencode' ? DEFAULT_OPENCODE_MAX_FRESH_TOKENS : undefined);
  return {
    command,
    modelId,
    effort: env.EVAL_ARM_EFFORT?.trim() || 'low',
    permissionMode: env.EVAL_ARM_PERMISSION?.trim() || 'always_allow',
    timeoutMs,
    launcher,
    provider: env.EVAL_ARM_PROVIDER?.trim() || 'opencode-go',
    systemPrompt:
      env.EVAL_ARM_SYSTEM_PROMPT?.trim() ||
      (launcher === 'opencode'
        ? DEFAULT_OPENCODE_SYSTEM_PROMPT
        : "You are Cairn's runner. Work in the checkout, fix the reported problem, run the tests, and finish."),
    ...(maxSteps === undefined ? {} : { maxSteps }),
    ...(maxFreshTokens === undefined ? {} : { maxFreshTokens }),
  };
}

export interface CliLaunch {
  exitCode: number | null;
  timedOut: boolean;
  wallMs: number;
  steps?: number;
  budgetExceeded?: 'max-steps' | 'max-fresh-tokens';
  detail?: string;
  stdout?: string;
  usage?: { input: number; output: number; cacheRead: number; costUsd: number };
}

export function billedEquivalentTokens(
  usage: { input?: number; output?: number; cacheRead?: number } | undefined,
): number {
  if (!usage) return 0;
  return (usage.input ?? 0) + (usage.output ?? 0) + Math.round((usage.cacheRead ?? 0) * 0.1);
}

function parseStepTokensFromLine(
  line: string,
  launcher: CliModel['launcher'],
): { input: number; output: number } | null {
  if (!line.startsWith('{')) return null;
  let event: {
    type?: string;
    message?: { usage?: { input?: number; output?: number } };
    part?: { tokens?: { input?: number; output?: number } };
  };
  try {
    event = JSON.parse(line);
  } catch {
    return null;
  }
  if (launcher === 'opencode' && event.type === 'step_finish' && event.part?.tokens !== undefined) {
    return {
      input: event.part.tokens.input ?? 0,
      output: event.part.tokens.output ?? 0,
    };
  }
  if (launcher === 'pi' && event.type === 'turn_end' && event.message?.usage !== undefined) {
    return {
      input: event.message.usage.input ?? 0,
      output: event.message.usage.output ?? 0,
    };
  }
  return null;
}

/** Sums the usage lines pi writes in `--mode json`; a launcher without them reports none. */
export function piUsage(stdout: string): CliLaunch['usage'] {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let costUsd = 0;
  let seen = false;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    let event: {
      type?: string;
      message?: {
        usage?: {
          input?: number;
          output?: number;
          cacheRead?: number;
          cost?: { total?: number };
        };
      };
    };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type !== 'turn_end' || event.message?.usage === undefined) continue;
    const usage = event.message.usage;
    input += usage.input ?? 0;
    output += usage.output ?? 0;
    cacheRead += usage.cacheRead ?? 0;
    costUsd += usage.cost?.total ?? 0;
    seen = true;
  }
  return seen ? { input, output, cacheRead, costUsd } : undefined;
}

/** Sums the step-finish token records opencode writes in `--format json`. */
export function opencodeUsage(stdout: string): CliLaunch['usage'] {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let costUsd = 0;
  let seen = false;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    let event: {
      type?: string;
      part?: {
        type?: string;
        cost?: number;
        tokens?: { input?: number; output?: number; cache?: { read?: number } };
      };
    };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type !== 'step_finish' || event.part?.tokens === undefined) continue;
    input += event.part.tokens.input ?? 0;
    output += event.part.tokens.output ?? 0;
    cacheRead += event.part.tokens.cache?.read ?? 0;
    costUsd += event.part.cost ?? 0;
    seen = true;
  }
  return seen ? { input, output, cacheRead, costUsd } : undefined;
}

export function launchArgs(model: CliModel, prompt: string, workDir: string): string[] {
  if (model.launcher === 'opencode') {
    const resolvedModel = model.modelId.includes('/')
      ? model.modelId
      : `${model.provider ?? 'vertex'}/${model.modelId}`;
    return [
      ...(model.args ?? []),
      'run',
      prompt,
      '--model',
      resolvedModel,
      '--format',
      'json',
      '--auto',
      '--archived',
      '--standalone',
      '--agent',
      'build',
      '--title',
      'cairn-eval',
    ];
  }
  if ((model.launcher ?? 'doubao') === 'pi') {
    return [
      ...(model.args ?? []),
      '-p',
      prompt,
      '--provider',
      model.provider ?? 'opencode-go',
      '--model',
      model.modelId,
      '--mode',
      'json',
      '--thinking',
      model.effort,
      '--no-session',
      '--no-context-files',
      '--no-skills',
      '--no-extensions',
      '--no-mcp',
      '--system-prompt',
      model.systemPrompt ?? '',
      '--tools',
      'read,edit,bash',
      '--approve',
    ];
  }
  return [
    ...(model.args ?? []),
    '-p',
    prompt,
    '-C',
    workDir,
    '--model',
    model.modelId,
    '--output-format',
    'json',
    '--permission-mode',
    model.permissionMode,
    '--effort',
    model.effort,
  ];
}

export async function launchCliAgent(
  model: CliModel,
  prompt: string,
  workDir: string,
  options: { captureStdout?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<CliLaunch> {
  const args = launchArgs(model, prompt, workDir);
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...options.env, PWD: workDir };
  const slotLease = await acquireEvalSlot({ label: 'eval', weight: 2, env: childEnv });
  try {
    return await new Promise((resolve) => {
      const started = Date.now();
      const child = spawn(model.command, args, {
        cwd: workDir,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      let stdout = '';
      let lineBuf = '';
      let liveSteps = 0;
      let liveFreshTokens = 0;
      let timedOut = false;
      let budgetExceeded: CliLaunch['budgetExceeded'];
      let terminating = false;
      let settled = false;
      let termTimer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      let giveUpTimer: NodeJS.Timeout | undefined;
      const terminateChild = () => {
        if (terminating) return;
        terminating = true;
        child.kill('SIGTERM');
        killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
      };
      const processLine = (line: string) => {
        const stepTokens = parseStepTokensFromLine(line, model.launcher);
        if (stepTokens === null) return;
        liveSteps += 1;
        liveFreshTokens += stepTokens.input + stepTokens.output;
        if (budgetExceeded !== undefined || timedOut) return;
        if (model.maxSteps !== undefined && liveSteps >= model.maxSteps) {
          budgetExceeded = 'max-steps';
          terminateChild();
        } else if (model.maxFreshTokens !== undefined && liveFreshTokens >= model.maxFreshTokens) {
          budgetExceeded = 'max-fresh-tokens';
          terminateChild();
        }
      };
      const settle = (launch: CliLaunch) => {
        if (settled) return;
        settled = true;
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        clearTimeout(giveUpTimer);
        resolve(launch);
      };
      child.stdout.on('data', (chunk: Buffer) => {
        const text = chunk.toString();
        stdout = `${stdout}${text}`.slice(-4_000_000);
        lineBuf += text;
        const lines = lineBuf.split('\n');
        lineBuf = lines.pop() ?? '';
        for (const line of lines) processLine(line);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = `${stderr}${chunk.toString()}`.slice(-4000);
      });
      termTimer = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, model.timeoutMs);
      giveUpTimer = setTimeout(() => {
        settle({
          exitCode: null,
          timedOut: true,
          wallMs: Date.now() - started,
          ...(liveSteps > 0 ? { steps: liveSteps } : {}),
          ...(budgetExceeded === undefined ? {} : { budgetExceeded }),
          detail: 'launcher did not exit after SIGKILL',
        });
      }, model.timeoutMs + 15_000);
      child.on('error', (error) => {
        settle({
          exitCode: null,
          timedOut: false,
          wallMs: Date.now() - started,
          ...(liveSteps > 0 ? { steps: liveSteps } : {}),
          detail: error.message,
        });
      });
      child.on('close', (code) => {
        if (lineBuf.trim() !== '') processLine(lineBuf.trim());
        const usage =
          (model.launcher ?? 'doubao') === 'pi'
            ? piUsage(stdout)
            : model.launcher === 'opencode'
              ? opencodeUsage(stdout)
              : undefined;
        settle({
          exitCode: code,
          timedOut,
          wallMs: Date.now() - started,
          ...(liveSteps > 0 ? { steps: liveSteps } : {}),
          ...(budgetExceeded === undefined ? {} : { budgetExceeded }),
          ...(stderr === '' ? {} : { detail: stderr.trim().slice(-1200) }),
          ...(options.captureStdout ? { stdout } : {}),
          ...(usage === undefined ? {} : { usage }),
        });
      });
    });
  } finally {
    slotLease.release();
  }
}
