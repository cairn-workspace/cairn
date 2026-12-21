import { spawn } from 'node:child_process';

export const MACOS_UNLOCK_KEYCHAIN_SERVICE = 'cairn.desktop.macos-unlock';
export const MACOS_UNLOCK_KEYCHAIN_ACCOUNT = 'cairn-macos-unlock';
export const MACOS_SECURITY_BIN = '/usr/bin/security';

export interface MacosUnlockStatus {
  supported: boolean;
  enabled: boolean;
  username: string | null;
  defaultUsername: string | null;
}

export interface MacosUnlockSaveInput {
  username?: string | null;
  password: string;
}

export interface KeychainRunnerInput {
  command: string;
  args: readonly string[];
  stdin?: string;
}

export interface KeychainRunnerResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export type KeychainRunner = (input: KeychainRunnerInput) => Promise<KeychainRunnerResult>;

export interface MacosUnlockOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  service?: string;
  account?: string;
  securityBin?: string;
  runner?: KeychainRunner;
}

export interface MacosUnlockAdapter {
  status(): Promise<MacosUnlockStatus>;
  save(input: MacosUnlockSaveInput): Promise<MacosUnlockStatus>;
  clear(): Promise<MacosUnlockStatus>;
}

interface StoredUnlockPayload {
  username?: unknown;
  password?: unknown;
}

export function quoteSecurityArg(value: string): string {
  if (value.includes('\r') || value.includes('\n')) {
    throw new Error('macOS Keychain argument must not contain newline characters');
  }
  const escaped = value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  return `"${escaped}"`;
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    const jsonQuoted = JSON.stringify(secret);
    const jsonInner = jsonQuoted.slice(1, -1);
    const securityEscaped = secret.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
    const variants = [jsonQuoted, jsonInner, securityEscaped, secret].filter(
      (v, idx, arr) => v.length > 0 && arr.indexOf(v) === idx,
    );
    variants.sort((a, b) => b.length - a.length);
    for (const variant of variants) {
      out = out.replaceAll(variant, '[REDACTED]');
    }
  }
  return out;
}

export function createNodeKeychainRunner(): KeychainRunner {
  return (input) =>
    new Promise<KeychainRunnerResult>((resolve, reject) => {
      const child = spawn(input.command, [...input.args], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', (err) => {
        reject(new Error(`failed to launch ${input.command}: ${err.message}`));
      });
      child.on('close', (code) => {
        resolve({
          ok: code === 0,
          exitCode: code,
          stdout,
          stderr,
        });
      });
      if (input.stdin !== undefined) {
        child.stdin.write(input.stdin);
      }
      child.stdin.end();
    });
}

function resolveDefaultMacosUsername(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string | null {
  if (platform !== 'darwin') return null;
  const raw = env.USER?.trim();
  return raw && raw.length > 0 ? raw : null;
}

function parseStoredUsername(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record: StoredUnlockPayload = parsed;
  if (typeof record.username !== 'string' || typeof record.password !== 'string') return null;
  const user = record.username.trim();
  if (user.length === 0 || record.password.length === 0) return null;
  return user;
}

export function createMacosUnlockAdapter(options: MacosUnlockOptions = {}): MacosUnlockAdapter {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const service = options.service ?? MACOS_UNLOCK_KEYCHAIN_SERVICE;
  const account = options.account ?? MACOS_UNLOCK_KEYCHAIN_ACCOUNT;
  const securityBin = options.securityBin ?? MACOS_SECURITY_BIN;
  const runner = options.runner ?? createNodeKeychainRunner();

  async function status(): Promise<MacosUnlockStatus> {
    if (platform !== 'darwin') {
      return {
        supported: false,
        enabled: false,
        username: null,
        defaultUsername: null,
      };
    }
    let username: string | null = null;
    try {
      const result = await runner({
        command: securityBin,
        args: ['find-generic-password', '-a', account, '-s', service, '-w'],
      });
      if (result.ok) {
        username = parseStoredUsername(result.stdout);
      }
    } catch {
      username = null;
    }
    return {
      supported: true,
      enabled: username !== null,
      username,
      defaultUsername: resolveDefaultMacosUsername(platform, env),
    };
  }

  async function save(input: MacosUnlockSaveInput): Promise<MacosUnlockStatus> {
    if (platform !== 'darwin') {
      throw new Error('macOS Keychain auto-unlock is only supported on macOS');
    }
    if (input.password.length === 0) {
      throw new Error('macOS unlock password must not be empty');
    }
    const explicitUser = input.username?.trim();
    const resolvedUser =
      explicitUser && explicitUser.length > 0
        ? explicitUser
        : resolveDefaultMacosUsername(platform, env);
    if (!resolvedUser) {
      throw new Error('macOS username could not be resolved');
    }
    const payload = JSON.stringify({
      v: 1,
      username: resolvedUser,
      password: input.password,
    });
    const secrets = [input.password, payload];
    const cmd = `add-generic-password -U -a ${quoteSecurityArg(account)} -s ${quoteSecurityArg(service)} -w ${quoteSecurityArg(payload)}\n`;
    let result: KeychainRunnerResult;
    try {
      result = await runner({
        command: securityBin,
        args: ['-i'],
        stdin: cmd,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(redactSecrets(msg, secrets));
    }
    if (!result.ok) {
      const stderr = redactSecrets(result.stderr.trim(), secrets);
      throw new Error(
        stderr.length > 0
          ? stderr
          : `macOS Keychain save failed with status ${result.exitCode ?? 'unknown'}`,
      );
    }
    return status();
  }

  async function clear(): Promise<MacosUnlockStatus> {
    if (platform !== 'darwin') {
      return {
        supported: false,
        enabled: false,
        username: null,
        defaultUsername: null,
      };
    }
    try {
      await runner({
        command: securityBin,
        args: ['delete-generic-password', '-a', account, '-s', service],
      });
    } catch {
      return status();
    }
    return status();
  }

  return { status, save, clear };
}
