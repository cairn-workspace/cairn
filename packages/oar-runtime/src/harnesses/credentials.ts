import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import type { CredentialStore, Runtime } from '@botiverse/oar';
import { readEnvValue } from '@cairn/shared/shell-env';
import { resolveAcpSpawnCommand, terminateChildProcessTree } from './acp/platform.js';
import { probeSafeEnv } from './probe-env.js';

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

export interface AntigravityHostTokenPayload {
  readonly raw: string;
  readonly email?: string;
}

export function readAntigravityHostTokenPayload(
  probeEnv: Readonly<Record<string, string | undefined>>,
  options?: ProbeAntigravityEmailOptions,
): AntigravityHostTokenPayload | null {
  const home =
    typeof probeEnv.HOME === 'string' && probeEnv.HOME.trim() !== ''
      ? probeEnv.HOME.trim()
      : homedir();
  const baseDir = join(home, '.gemini', 'antigravity-cli');
  for (const filename of ['antigravity-oauth-token-unified', 'antigravity-oauth-token']) {
    const filePath = join(baseDir, filename);
    if (!existsSync(filePath)) continue;
    try {
      const raw = readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const email = projectAntigravityStoredEmail(parsed);
      return { raw, ...(email !== undefined ? { email } : {}) };
    } catch (err) {
      if (errorCodeOf(err) !== 'ENOENT') {
        warnCredentialsError('read antigravity credential file', err, filename);
      }
    }
  }

  const platform = options?.platform ?? process.platform;
  const forceFileOnly = probeEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === '1';
  const canReadDefaultKeychain =
    options?.allowDefaultKeychain === true ||
    (!forceFileOnly &&
      (options?.readMacKeychainSecret !== undefined ||
        !probeEnv.HOME ||
        resolve(home) === resolve(homedir())));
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
        return { raw: decoded, ...(email !== undefined ? { email } : {}) };
      } catch (err) {
        warnCredentialsError('parse antigravity keychain entry', err, account);
      }
    }
  }
  return null;
}

export function probeAntigravityLocalEmail(
  probeEnv: Readonly<Record<string, string | undefined>>,
  options?: ProbeAntigravityEmailOptions,
): string | undefined {
  return readAntigravityHostTokenPayload(probeEnv, options)?.email;
}

export type AntigravityLocalPlanProbeResult =
  | { readonly kind: 'ok'; readonly plan: string }
  | { readonly kind: 'signed-out' }
  | { readonly kind: 'auth-rejected' }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'error' };

const ANTIGRAVITY_AUTH_REJECTION_RE =
  /not logged in|unauthoriz|unauthenticat|login required|sign in|auth_required|invalid_grant|expired/i;

function isAntigravityAuthError(error: unknown): boolean {
  if (error === null || error === undefined) return false;
  const text = typeof error === 'string' ? error : JSON.stringify(error);
  return ANTIGRAVITY_AUTH_REJECTION_RE.test(text);
}

export async function probeAntigravityLocalPlanStatus(
  command: string,
  probeEnv: Readonly<Record<string, string | undefined>>,
  options?: ProbeAntigravityEmailOptions & { readonly timeoutMs?: number },
): Promise<AntigravityLocalPlanProbeResult> {
  if (readAntigravityHostTokenPayload(probeEnv, options) === null) {
    return { kind: 'signed-out' };
  }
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

  const timeoutMs = Math.min(Math.max(options?.timeoutMs ?? 12_000, 200), 15_000);
  const spawnEnv = {
    ...probeSafeEnv('antigravity', probeEnv),
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
  };
  const resolved = resolveAcpSpawnCommand(command, ['acp'], { env: spawnEnv });
  if (resolved === null) return { kind: 'error' };
  const child = spawn(resolved.command, [...resolved.args], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: spawnEnv,
    shell: resolved.shell,
    windowsHide: true,
    detached: process.platform !== 'win32',
  });

  let exited = false;
  const onExited = new Promise<void>((resolveExit) => {
    child.once('exit', () => {
      exited = true;
      resolveExit();
    });
    child.once('error', () => {
      exited = true;
      resolveExit();
    });
  });

  return await new Promise<AntigravityLocalPlanProbeResult>((resolvePromise) => {
    let settled = false;
    let rl: ReturnType<typeof createInterface> | undefined;
    const finish = (result: AntigravityLocalPlanProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rl?.close();
      void terminateChildProcessTree(child, 500, {
        isExited: () => exited,
        onExited,
      })
        .catch((err) => {
          if (errorCodeOf(err) !== 'ESRCH') {
            warnCredentialsError('terminate antigravity acp probe process', err);
          }
        })
        .finally(() => {
          resolvePromise(result);
        });
    };

    const timer = setTimeout(() => finish({ kind: 'timeout' }), timeoutMs);
    timer.unref?.();

    if (!child.stdin || !child.stdout) {
      finish({ kind: 'error' });
      return;
    }

    // Stream write/read errors (e.g. EPIPE when child exits before reading stdin)
    // arrive asynchronously as 'error' events, not thrown exceptions from write().
    // Keep these listeners attached after settle so late EPIPE never crashes the host.
    child.stdin.on('error', () => finish({ kind: 'error' }));
    child.stdout.on('error', () => finish({ kind: 'error' }));

    rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (settled || !line.trim()) return;
      try {
        const msg = JSON.parse(line) as {
          id?: unknown;
          error?: unknown;
          result?: {
            agentCapabilities?: { _meta?: { antigravity?: { tier?: unknown } } };
            _meta?: { antigravity?: { tier?: { name?: unknown } } };
          };
        };
        if (msg.id === 1) {
          if (msg.error !== undefined) {
            finish(
              isAntigravityAuthError(msg.error) ? { kind: 'auth-rejected' } : { kind: 'error' },
            );
            return;
          }
          const directTier = msg.result?._meta?.antigravity?.tier?.name;
          if (typeof directTier === 'string' && directTier.trim() !== '') {
            finish({ kind: 'ok', plan: directTier.trim().slice(0, 64) });
            return;
          }
          if (msg.result?.agentCapabilities?._meta?.antigravity?.tier !== true) {
            finish({ kind: 'error' });
            return;
          }
          if (!settled && child.stdin?.writable) {
            child.stdin.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'authenticate',
                params: { methodId: authMethod },
              })}\n`,
            );
          }
        } else if (msg.id === 2) {
          if (msg.error !== undefined) {
            finish(
              isAntigravityAuthError(msg.error) ? { kind: 'auth-rejected' } : { kind: 'error' },
            );
            return;
          }
          const rawName = msg.result?._meta?.antigravity?.tier?.name;
          const trimmed = typeof rawName === 'string' ? rawName.trim() : '';
          finish(trimmed !== '' ? { kind: 'ok', plan: trimmed.slice(0, 64) } : { kind: 'error' });
        }
      } catch (err) {
        if (!(err instanceof SyntaxError) || line.trim().startsWith('{')) {
          warnCredentialsError('parse antigravity acp probe message', err);
        }
      }
    });

    child.on('error', () => finish({ kind: 'error' }));
    child.on('exit', () => finish({ kind: 'error' }));

    try {
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
          },
        })}\n`,
      );
    } catch (err) {
      warnCredentialsError('write antigravity acp initialize request', err);
      finish({ kind: 'error' });
    }
  });
}

export async function probeAntigravityLocalPlan(
  command: string,
  probeEnv: Readonly<Record<string, string | undefined>>,
  options?: ProbeAntigravityEmailOptions & { readonly timeoutMs?: number },
): Promise<string | undefined> {
  const result = await probeAntigravityLocalPlanStatus(command, probeEnv, options);
  return result.kind === 'ok' ? result.plan : undefined;
}

export interface LocalFastAuthResult {
  readonly loggedIn: boolean;
  readonly email?: string;
  readonly displayName?: string;
  readonly accountId?: string;
  readonly plan?: string;
  readonly fingerprintPaths: readonly string[];
}

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function envHomeDir(env: Readonly<Record<string, string | undefined>>): string {
  return nonEmptyText(env.HOME) ?? nonEmptyText(env.USERPROFILE) ?? homedir();
}

function decodeJwtPayloadRecord(token: unknown): Record<string, unknown> | null {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function stripTomlCommentLine(line: string): string {
  let quote: string | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
    } else if (quote === '"' && ch === '\\') {
      escaped = true;
    } else if (quote === ch) {
      quote = null;
    } else if (quote === null && (ch === '"' || ch === "'")) {
      quote = ch;
    } else if (quote === null && ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function codexConfigAllowsFileStore(text: string): boolean {
  let inTable = false;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = stripTomlCommentLine(rawLine).trim();
    if (line.startsWith('[')) inTable = true;
    if (
      /\bcli_auth_credentials_store\b/u.test(line) &&
      (inTable || !/^cli_auth_credentials_store\s*=\s*(?:"file"|'file')$/u.test(line))
    ) {
      return false;
    }
  }
  return true;
}

function codexSystemConfigPaths(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): string[] {
  if (platform === 'win32') {
    const programData = nonEmptyText(env.ProgramData);
    return programData
      ? [
          win32.join(programData, 'OpenAI', 'Codex', 'config.toml'),
          win32.join(programData, 'OpenAI', 'Codex', 'managed_config.toml'),
        ]
      : [];
  }
  return ['/etc/codex/config.toml', '/etc/codex/managed_config.toml'];
}

export function probeCodexLocalAuth(
  probeEnv: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): LocalFastAuthResult {
  const pathJoin = platform === 'win32' ? win32.join : join;
  const home = envHomeDir(probeEnv);
  const codexHome = nonEmptyText(probeEnv.CODEX_HOME) ?? pathJoin(home, '.codex');
  const authPath = pathJoin(codexHome, 'auth.json');
  const configPath = pathJoin(codexHome, 'config.toml');
  const configFiles = [configPath, ...codexSystemConfigPaths(probeEnv, platform)];
  const fingerprintPaths = [authPath, configPath].filter((p) => existsSync(p));
  for (const cfg of configFiles) {
    if (!existsSync(cfg)) continue;
    try {
      const text = readFileSync(cfg, 'utf8');
      if (!codexConfigAllowsFileStore(text)) {
        return { loggedIn: false, fingerprintPaths };
      }
    } catch {
      return { loggedIn: false, fingerprintPaths };
    }
  }
  if (!existsSync(authPath)) return { loggedIn: false, fingerprintPaths };
  try {
    const root = JSON.parse(readFileSync(authPath, 'utf8')) as Record<string, unknown>;
    if (!root || typeof root !== 'object' || Array.isArray(root)) {
      return { loggedIn: false, fingerprintPaths };
    }
    if (root.auth_mode !== undefined && root.auth_mode !== 'chatgpt') {
      return { loggedIn: false, fingerprintPaths };
    }
    const tokens =
      root.tokens && typeof root.tokens === 'object' && !Array.isArray(root.tokens)
        ? (root.tokens as Record<string, unknown>)
        : null;
    if (tokens === null) return { loggedIn: false, fingerprintPaths };
    const accountId = nonEmptyText(tokens.account_id);
    const payload = decodeJwtPayloadRecord(tokens.id_token);
    const authClaim =
      payload?.['https://api.openai.com/auth'] &&
      typeof payload['https://api.openai.com/auth'] === 'object' &&
      !Array.isArray(payload['https://api.openai.com/auth'])
        ? (payload['https://api.openai.com/auth'] as Record<string, unknown>)
        : null;
    const claimAccountId = nonEmptyText(authClaim?.chatgpt_account_id);
    if (accountId && claimAccountId && claimAccountId !== accountId) {
      return { loggedIn: false, fingerprintPaths };
    }
    const email = validEmailString(payload?.email);
    const plan = nonEmptyText(authClaim?.chatgpt_plan_type);
    const hasAccess = nonEmptyText(tokens.access_token) !== undefined;
    if (!accountId && !email && !hasAccess) {
      return { loggedIn: false, fingerprintPaths };
    }
    return {
      loggedIn: true,
      ...(email !== undefined ? { email } : {}),
      ...(accountId !== undefined ? { accountId } : {}),
      ...(plan !== undefined ? { plan } : {}),
      fingerprintPaths,
    };
  } catch {
    return { loggedIn: false, fingerprintPaths };
  }
}

export function probeClaudeLocalAuth(
  probeEnv: Readonly<Record<string, string | undefined>>,
): LocalFastAuthResult {
  const home = envHomeDir(probeEnv);
  const configDir = nonEmptyText(probeEnv.CLAUDE_CONFIG_DIR) ?? join(home, '.claude');
  const credentialsPath = join(configDir, '.credentials.json');
  const statePaths = [join(configDir, '.claude.json'), join(home, '.claude.json')];
  const fingerprintPaths = [credentialsPath, ...statePaths].filter((p) => existsSync(p));
  const hasCredentials = existsSync(credentialsPath);
  let email: string | undefined;
  let displayName: string | undefined;
  for (const statePath of statePaths) {
    if (!existsSync(statePath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
      const oauth =
        parsed?.oauthAccount &&
        typeof parsed.oauthAccount === 'object' &&
        !Array.isArray(parsed.oauthAccount)
          ? (parsed.oauthAccount as Record<string, unknown>)
          : null;
      email ??= validEmailString(oauth?.emailAddress);
      displayName ??= nonEmptyText(oauth?.displayName);
      if (email !== undefined) break;
    } catch {}
  }
  if (!hasCredentials && email === undefined) {
    return { loggedIn: false, fingerprintPaths };
  }
  return {
    loggedIn: true,
    ...(email !== undefined ? { email } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
    fingerprintPaths,
  };
}

export function probeCodebuddyLocalAuth(
  probeEnv: Readonly<Record<string, string | undefined>>,
): LocalFastAuthResult {
  const home = envHomeDir(probeEnv);
  const storageDir = join(home, '.codebuddy', 'local_storage');
  if (!existsSync(storageDir)) return { loggedIn: false, fingerprintPaths: [] };
  const fingerprintPaths: string[] = [];
  try {
    const entries = readdirSync(storageDir)
      .filter((name) => name.startsWith('entry_') && name.endsWith('.info'))
      .slice(0, 24);
    for (const name of entries) {
      const filePath = join(storageDir, name);
      try {
        const st = statSync(filePath);
        if (!st.isFile() || st.size > 512 * 1024) continue;
        fingerprintPaths.push(filePath);
        const text = readFileSync(filePath, 'utf8');
        if (!text.includes('"userId"')) continue;
        const parsed = JSON.parse(text) as unknown;
        const rows = Array.isArray(parsed) ? parsed : [parsed];
        for (const row of rows) {
          if (!row || typeof row !== 'object') continue;
          const userId = nonEmptyText((row as Record<string, unknown>).userId);
          if (userId !== undefined) {
            return {
              loggedIn: true,
              accountId: userId,
              fingerprintPaths: [filePath],
            };
          }
        }
      } catch {}
    }
  } catch {
    return { loggedIn: false, fingerprintPaths };
  }
  return { loggedIn: false, fingerprintPaths };
}

export function antigravityLocalCredentialPaths(
  probeEnv: Readonly<Record<string, string | undefined>>,
): string[] {
  const home = envHomeDir(probeEnv);
  return [
    join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'),
    join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
  ].filter((filePath) => existsSync(filePath));
}
