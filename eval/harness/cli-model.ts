import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DEFAULT_CLAUDE_BIN = join(homedir(), '.local', 'bin', 'claude');

export interface CliModelUsage {
  prompt: number;
  completion: number;
  cached: number;
}

export function isClaudeModelSpec(modelSpec: string): boolean {
  return modelSpec.startsWith('claude/') && modelSpec.length > 'claude/'.length;
}

export function resolveClaudeBin(): string {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  if (existsSync(DEFAULT_CLAUDE_BIN)) return DEFAULT_CLAUDE_BIN;
  return 'claude';
}

interface ClaudeJsonPayload {
  is_error?: boolean;
  result?: unknown;
  error?: unknown;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

export function parseClaudeJsonOutput(stdout: string): {
  text: string;
  usage: CliModelUsage;
} {
  const lines = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  let parsed: ClaudeJsonPayload | null = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line === undefined || !line.startsWith('{')) continue;
    try {
      parsed = JSON.parse(line) as ClaudeJsonPayload;
      break;
    } catch {}
  }
  if (parsed === null) {
    throw new Error(`claude returned invalid JSON output: ${stdout.slice(-300)}`);
  }
  if (parsed.is_error === true) {
    const detail = parsed.result ?? parsed.error ?? 'unknown error';
    throw new Error(`claude returned error: ${String(detail).slice(0, 300)}`);
  }
  const u = parsed.usage ?? {};
  const prompt =
    (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
  return {
    text: typeof parsed.result === 'string' ? parsed.result : '',
    usage: {
      prompt,
      completion: u.output_tokens ?? 0,
      cached: u.cache_read_input_tokens ?? 0,
    },
  };
}

export async function runClaudePrompt(opts: {
  modelSpec: string;
  prompt: string;
  systemPrompt?: string;
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ text: string; usage: CliModelUsage }> {
  const claudeModel = opts.modelSpec.slice('claude/'.length);
  const args = [
    '-p',
    '--tools',
    '',
    '--no-session-persistence',
    '--setting-sources',
    '',
    ...(opts.systemPrompt ? ['--system-prompt', opts.systemPrompt] : []),
    '--output-format',
    'json',
    '--model',
    claudeModel,
    opts.prompt,
  ];
  const env = { ...process.env };
  delete env.CLAUDECODE;

  const timeoutMs = opts.timeoutMs ?? 150_000;
  const { stdout, stderr, code } = await new Promise<{
    stdout: string;
    stderr: string;
    code: number | null;
  }>((resolvePromise, reject) => {
    const child = spawn(resolveClaudeBin(), args, {
      cwd: opts.cwd ?? '/tmp',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => {
      out += d.toString();
    });
    child.stderr.on('data', (d) => {
      err += d.toString();
    });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`claude timed out after ${timeoutMs}ms; stderr=${err.slice(-300)}`));
    }, timeoutMs);
    const onAbort = () => child.kill('SIGTERM');
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (spawnErr) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      reject(spawnErr);
    });
    child.on('close', (c) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolvePromise({ stdout: out, stderr: err, code: c });
    });
  });

  if (code !== 0) {
    throw new Error(
      `claude failed (${code}) for ${opts.modelSpec}: ${stdout.slice(-400)} ${stderr.slice(-400)}`,
    );
  }
  return parseClaudeJsonOutput(stdout);
}
