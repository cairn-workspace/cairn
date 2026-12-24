import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import type { CredentialStore, Runtime } from '@botiverse/oar';
import { readEnvValue } from '@cairn/shared/shell-env';

function errorCodeOf(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  return typeof err.code === 'string' ? err.code : undefined;
}

function warnCredentialsError(action: string, err: unknown, target?: string): void {
  const msg = err instanceof Error ? err.message : String(err);
  const suffix = target ? ` (${target})` : '';
  console.warn(`[oar-runtime/credentials] ${action}${suffix} failed: ${msg}`);
}

function envDir(
  env: Readonly<Record<string, string | undefined>>,
  primary?: string,
  fallbacks?: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (primary) {
    const val = readEnvValue(env, primary, platform)?.trim();
    if (val) return val;
  }
  if (fallbacks) {
    for (const key of fallbacks) {
      const val = readEnvValue(env, key, platform)?.trim();
      if (val) return val;
    }
  }
  return undefined;
}

export function resolveCredentialStorePath(
  store: CredentialStore,
  env: Readonly<Record<string, string | undefined>> = process.env,
  homeDir: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (store.kind === 'keychain' || store.relativeTo === 'cwd') return null;
  const pathJoin = platform === 'win32' ? win32.join : join;
  const fromEnv = envDir(env, store.directoryEnv, store.fallbackDirectoryEnvs, platform);
  const baseDir =
    fromEnv ??
    (store.defaultDirectory !== undefined
      ? store.defaultDirectory === '.'
        ? homeDir
        : pathJoin(homeDir, store.defaultDirectory)
      : null);
  if (baseDir === null) return null;
  return store.path !== undefined ? pathJoin(baseDir, store.path) : baseDir;
}

export function runtimeStorePaths(
  runtime: Pick<Runtime, 'credentials'>,
  env: Readonly<Record<string, string | undefined>> = process.env,
  homeDir: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  const out: string[] = [];
  for (const store of runtime.credentials?.stores ?? []) {
    const resolved = resolveCredentialStorePath(store, env, homeDir, platform);
    if (resolved !== null) out.push(resolved);
  }
  return out;
}

export function runtimePrimaryStoreFile(
  runtime: Pick<Runtime, 'credentials'>,
  env: Readonly<Record<string, string | undefined>> = process.env,
  homeDir: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string | null {
  for (const store of runtime.credentials?.stores ?? []) {
    if (store.kind !== 'file' || store.relativeTo === 'cwd' || store.path === undefined) continue;
    const resolved = resolveCredentialStorePath(store, env, homeDir, platform);
    if (resolved !== null) return resolved;
  }
  return null;
}

export function runtimeDefaultHomeDir(
  runtime: Pick<Runtime, 'credentials'>,
  env: Readonly<Record<string, string | undefined>> = process.env,
  homeDir: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string | null {
  const pathJoin = platform === 'win32' ? win32.join : join;
  for (const store of runtime.credentials?.stores ?? []) {
    if (store.kind === 'keychain' || store.relativeTo === 'cwd') continue;
    if (!store.defaultDirectory || store.defaultDirectory === '.') continue;
    const fromEnv = envDir(env, store.directoryEnv, store.fallbackDirectoryEnvs, platform);
    return fromEnv ?? pathJoin(homeDir, store.defaultDirectory);
  }
  return null;
}

export function runtimeSecretEnvKeys(runtime: Pick<Runtime, 'credentials'>): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of runtime.credentials?.env ?? []) {
    if (!entry.secret || seen.has(entry.name)) continue;
    seen.add(entry.name);
    out.push(entry.name);
  }
  return out;
}

function validEmailString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.includes('@') && trimmed.length >= 3 ? trimmed : undefined;
}

function jwtPayloadEmail(token: unknown): string | undefined {
  if (typeof token !== 'string') return undefined;
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) return undefined;
  try {
    const padded = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = Buffer.from(padded, 'base64').toString('utf8');
    const parsed = JSON.parse(json) as Record<string, unknown>;
    return validEmailString(parsed.email);
  } catch {
    return undefined;
  }
}

function projectAntigravityStoredEmail(parsed: Record<string, unknown>): string | undefined {
  const nestedToken =
    parsed.token && typeof parsed.token === 'object' && !Array.isArray(parsed.token)
      ? (parsed.token as Record<string, unknown>)
      : undefined;
  return (
    validEmailString(parsed.id_token_email) ??
    validEmailString(parsed.email) ??
    jwtPayloadEmail(parsed.id_token) ??
    jwtPayloadEmail(nestedToken?.id_token)
  );
}

function readDarwinKeychainSecret(service: string, account: string): string | undefined {
  try {
    return execFileSync(
      '/usr/bin/security',
      ['find-generic-password', '-s', service, '-a', account, '-w'],
      { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
  } catch {
    return undefined;
  }
}

export interface ProbeAntigravityEmailOptions {
  readonly platform?: NodeJS.Platform;
  readonly allowDefaultKeychain?: boolean;
  readonly readMacKeychainSecret?: (service: string, account: string) => string | undefined;
}

export function probeAntigravityLocalEmail(
  probeEnv: Readonly<Record<string, string | undefined>>,
  options?: ProbeAntigravityEmailOptions,
): string | undefined {
  const home =
    typeof probeEnv.HOME === 'string' && probeEnv.HOME.trim() !== ''
      ? probeEnv.HOME.trim()
      : homedir();
  const baseDir = join(home, '.gemini', 'antigravity-cli');
  for (const filename of ['antigravity-oauth-token-unified', 'antigravity-oauth-token']) {
    const filePath = join(baseDir, filename);
    if (!existsSync(filePath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const email = projectAntigravityStoredEmail(parsed);
      if (email !== undefined) return email;
    } catch (err) {
      if (errorCodeOf(err) !== 'ENOENT') {
        warnCredentialsError('read antigravity credential file', err, filename);
      }
    }
  }

  const platform = options?.platform ?? process.platform;
  const canReadDefaultKeychain =
    options?.allowDefaultKeychain === true ||
    options?.readMacKeychainSecret !== undefined ||
    !probeEnv.HOME ||
    resolve(home) === resolve(homedir());
  if (platform === 'darwin' && canReadDefaultKeychain) {
    const reader = options?.readMacKeychainSecret ?? readDarwinKeychainSecret;
    for (const account of ['antigravity-unified', 'antigravity']) {
      const raw = reader('gemini', account);
      if (typeof raw !== 'string' || raw.trim() === '') continue;
      try {
        const trimmed = raw.trim();
        const decoded = trimmed.startsWith('go-keyring-base64:')
          ? Buffer.from(trimmed.slice('go-keyring-base64:'.length), 'base64').toString('utf8')
          : trimmed;
        const parsed = JSON.parse(decoded) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        const email = projectAntigravityStoredEmail(parsed);
        if (email !== undefined) return email;
      } catch (err) {
        warnCredentialsError('parse antigravity keychain entry', err, account);
      }
    }
  }
  return undefined;
}

export async function probeAntigravityLocalPlan(
  command: string,
  probeEnv: Readonly<Record<string, string | undefined>>,
  options?: { readonly timeoutMs?: number },
): Promise<string | undefined> {
  const home =
    typeof probeEnv.HOME === 'string' && probeEnv.HOME.trim() !== ''
      ? probeEnv.HOME.trim()
      : homedir();
  let authMethod = 'terminal-login';
  try {
    const authStatePath = join(home, '.gemini', 'antigravity-cli', 'cache', 'acp-auth-state.json');
    if (existsSync(authStatePath)) {
      const parsed = JSON.parse(readFileSync(authStatePath, 'utf8')) as { methodId?: unknown };
      if (parsed?.methodId === 'oauth-business') authMethod = 'oauth-business';
    }
  } catch (err) {
    if (errorCodeOf(err) !== 'ENOENT') {
      warnCredentialsError('read antigravity acp-auth-state.json', err);
    }
  }

  const timeoutMs = Math.min(Math.max(options?.timeoutMs ?? 4_000, 200), 5_000);
  const child = spawn(command, ['acp'], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...probeEnv, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
  });

  return await new Promise<string | undefined>((resolvePromise) => {
    let settled = false;
    const finish = (plan: string | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch (err) {
        if (errorCodeOf(err) !== 'ESRCH') {
          warnCredentialsError('terminate antigravity acp probe process', err);
        }
      }
      resolvePromise(plan);
    };

    const timer = setTimeout(() => finish(undefined), timeoutMs);
    timer.unref?.();

    if (!child.stdin || !child.stdout) {
      finish(undefined);
      return;
    }

    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (settled || !line.trim()) return;
      try {
        const msg = JSON.parse(line) as {
          id?: unknown;
          result?: {
            agentCapabilities?: { _meta?: { antigravity?: { tier?: unknown } } };
            _meta?: { antigravity?: { tier?: { name?: unknown } } };
          };
        };
        if (msg.id === 1) {
          if (msg.result?.agentCapabilities?._meta?.antigravity?.tier !== true) {
            finish(undefined);
            return;
          }
          child.stdin?.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'authenticate',
              params: { methodId: authMethod },
            })}\n`,
          );
        } else if (msg.id === 2) {
          const rawName = msg.result?._meta?.antigravity?.tier?.name;
          const trimmed = typeof rawName === 'string' ? rawName.trim() : '';
          finish(trimmed !== '' ? trimmed.slice(0, 64) : undefined);
        }
      } catch (err) {
        if (!(err instanceof SyntaxError) || line.trim().startsWith('{')) {
          warnCredentialsError('parse antigravity acp probe message', err);
        }
      }
    });

    child.on('error', () => finish(undefined));
    child.on('exit', () => finish(undefined));

    try {
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
            clientInfo: { name: 'cairn', version: '0.0.0' },
          },
        })}\n`,
      );
    } catch {
      finish(undefined);
    }
  });
}
