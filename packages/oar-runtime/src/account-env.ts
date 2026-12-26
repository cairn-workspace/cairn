import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import type { OarRunnerAccountVendor } from '@cairn/shared';
import { WORKSPACE_MARKERS } from '@cairn/shared';
import { chmodPosixSync } from '@cairn/shared/posix-fs';
import {
  accountDirectoryEnvFor,
  primaryStoreDotDirFor,
  XDG_DIRECTORY_ENVS,
} from './account-directory-env.js';

export {
  accountDirectoryEnvFor,
  accountDirectoryEnvKeysFor,
  probeEnvScopeKeyFromEnv,
  vendorHasAccountDirectoryEnv,
} from './account-directory-env.js';

function errorCodeOf(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  return typeof err.code === 'string' ? err.code : undefined;
}

function warnAccountEnvError(action: string, target: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  console.warn(`[oar-runtime/account-env] ${action} (${target}) failed: ${msg}`);
}

export interface AccountEnvOptions {
  readonly hostHome?: string;
}

export function ensureDir0700(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodPosixSync(dir, 0o700);
  } catch (err) {
    warnAccountEnvError('chmod 0700 directory', dir, err);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveHostContext(
  home: string,
  options?: AccountEnvOptions,
): { readonly effectiveHostHome: string; readonly withinHostHome: boolean } {
  const effectiveHostHome = options?.hostHome ?? homedir();
  const resolvedHome = resolve(home);
  const resolvedHost = resolve(effectiveHostHome);
  const withinHostHome =
    options?.hostHome !== undefined ||
    resolvedHome === resolvedHost ||
    resolvedHome.startsWith(`${resolvedHost}${sep}`);
  return { effectiveHostHome, withinHostHome };
}

function writePrivateFileIfChanged(filePath: string, content: string): void {
  let current: string | undefined;
  try {
    current = readFileSync(filePath, 'utf8');
  } catch (err) {
    if (errorCodeOf(err) !== 'ENOENT') {
      warnAccountEnvError('read private file', filePath, err);
    }
  }
  if (current === content) {
    try {
      chmodPosixSync(filePath, 0o600);
    } catch (err) {
      warnAccountEnvError('chmod 0600 private file', filePath, err);
    }
    return;
  }
  ensureDir0700(dirname(filePath));
  writeFileSync(filePath, content, { mode: 0o600 });
  try {
    chmodPosixSync(filePath, 0o600);
  } catch (err) {
    warnAccountEnvError('chmod 0600 private file', filePath, err);
  }
}

function ensureSymlink(target: string, linkPath: string, type: 'dir' | 'file'): void {
  ensureDir0700(dirname(linkPath));
  const resolvedTarget = resolve(target);
  try {
    const st = lstatSync(linkPath);
    if (!st.isSymbolicLink()) return;
    const currentTarget = readlinkSync(linkPath);
    if (resolve(dirname(linkPath), currentTarget) === resolvedTarget) return;
    unlinkSync(linkPath);
  } catch (err) {
    if (errorCodeOf(err) !== 'ENOENT') {
      warnAccountEnvError('inspect or replace symlink', linkPath, err);
    }
  }
  try {
    symlinkSync(
      target,
      linkPath,
      type === 'dir' && process.platform === 'win32' ? 'junction' : type,
    );
  } catch (err) {
    if (errorCodeOf(err) !== 'EEXIST') {
      warnAccountEnvError('create symlink', linkPath, err);
    }
  }
}

function linkFirstExisting(
  candidates: readonly string[],
  linkPath: string,
  type: 'dir' | 'file',
): void {
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      ensureSymlink(candidate, linkPath, type);
      return;
    }
  }
}

function linkDotDirSkillsAndAgents(
  effectiveHostHome: string,
  targetDir: string,
  dotDir: string,
): void {
  const agents = join(effectiveHostHome, WORKSPACE_MARKERS.agentsDir);
  const vendorHome = join(effectiveHostHome, dotDir);
  linkFirstExisting(
    [join(agents, 'skills'), join(vendorHome, 'skills')],
    join(targetDir, 'skills'),
    'dir',
  );
  linkFirstExisting(
    [join(agents, 'AGENTS.md'), join(vendorHome, 'AGENTS.md')],
    join(targetDir, 'AGENTS.md'),
    'file',
  );
}

function linkSharedHistorySubdir(sharedRoot: string, linkPath: string): void {
  ensureDir0700(sharedRoot);
  ensureSymlink(sharedRoot, linkPath, 'dir');
}

function stripTrailingCommasFromJson(text: string): string {
  let out = '';
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const ch = text[i] ?? '';
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1] ?? '';
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (
        j < text.length &&
        (text[j] === ' ' || text[j] === '\t' || text[j] === '\r' || text[j] === '\n')
      ) {
        j += 1;
      }
      if (text[j] === '}' || text[j] === ']') {
        i += 1;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function parseJsoncObject(raw: string): Record<string, unknown> | null {
  let out = '';
  let i = 0;
  let inString = false;
  while (i < raw.length) {
    const ch = raw[i] ?? '';
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < raw.length) {
        out += raw[i + 1] ?? '';
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  try {
    const parsed: unknown = JSON.parse(stripTrailingCommasFromJson(out));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isMcpServersTomlHeader(trimmedLine: string): boolean {
  if (!trimmedLine.startsWith('[')) return false;
  let pos = trimmedLine.startsWith('[[') ? 2 : 1;
  while (pos < trimmedLine.length && (trimmedLine[pos] === ' ' || trimmedLine[pos] === '\t')) {
    pos += 1;
  }
  let key = '';
  const quote = trimmedLine[pos];
  if (quote === '"' || quote === "'") {
    pos += 1;
    while (pos < trimmedLine.length) {
      const ch = trimmedLine[pos] ?? '';
      if (quote === '"' && ch === '\\' && pos + 1 < trimmedLine.length) {
        key += trimmedLine[pos + 1] ?? '';
        pos += 2;
        continue;
      }
      if (ch === quote) {
        pos += 1;
        break;
      }
      key += ch;
      pos += 1;
    }
  } else {
    while (pos < trimmedLine.length && /[A-Za-z0-9_-]/.test(trimmedLine[pos] ?? '')) {
      key += trimmedLine[pos] ?? '';
      pos += 1;
    }
  }
  if (key !== 'mcp_servers') return false;
  while (pos < trimmedLine.length && (trimmedLine[pos] === ' ' || trimmedLine[pos] === '\t')) {
    pos += 1;
  }
  return trimmedLine[pos] === '.' || trimmedLine[pos] === ']';
}

function scanTomlLineState(
  line: string,
  state: { quote: '"""' | "'''" | null; arrayDepth: number },
  startIndex = 0,
): void {
  let i = startIndex;
  while (i < line.length) {
    if (state.quote !== null) {
      if (state.quote === '"""' && line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line.startsWith(state.quote, i)) {
        state.quote = null;
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }
    const ch = line[i] ?? '';
    if (ch === '#') break;
    if (line.startsWith('"""', i)) {
      state.quote = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      state.quote = "'''";
      i += 3;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i += 1;
      while (i < line.length) {
        if (ch === '"' && line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === ch) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '[') state.arrayDepth += 1;
    else if (ch === ']' && state.arrayDepth > 0) state.arrayDepth -= 1;
    i += 1;
  }
}

function extractAndStripTomlMcp(text: string): {
  readonly nonMcpText: string;
  readonly mcpText: string;
} {
  if (text.trim() === '') return { nonMcpText: '', mcpText: '' };
  const nonMcpLines: string[] = [];
  const mcpLines: string[] = [];
  let inMcpSection = false;
  const state: { quote: '"""' | "'''" | null; arrayDepth: number } = {
    quote: null,
    arrayDepth: 0,
  };

  for (const line of text.split(/\r?\n/)) {
    if (state.quote === null && state.arrayDepth === 0) {
      const trimmed = line.trim();
      if (trimmed.startsWith('[')) {
        inMcpSection = isMcpServersTomlHeader(trimmed);
        if (inMcpSection) mcpLines.push(line);
        else nonMcpLines.push(line);
        const headerEnd = trimmed.startsWith('[[') ? line.indexOf(']]') + 2 : line.indexOf(']') + 1;
        scanTomlLineState(line, state, headerEnd > 0 ? headerEnd : line.length);
        continue;
      }
    }
    if (inMcpSection) mcpLines.push(line);
    else nonMcpLines.push(line);
    scanTomlLineState(line, state);
  }

  const normalize = (lines: string[]) =>
    lines
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

  return {
    nonMcpText: normalize(nonMcpLines),
    mcpText: normalize(mcpLines),
  };
}

function stripClaudeAccountMcp(accountDir: string): void {
  const acctFile = join(accountDir, '.claude.json');
  if (!existsSync(acctFile)) return;
  let acctObj: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(acctFile, 'utf8'));
    if (!isPlainObject(parsed) || !('mcpServers' in parsed)) return;
    acctObj = { ...parsed };
  } catch {
    return;
  }
  delete acctObj.mcpServers;
  writePrivateFileIfChanged(acctFile, `${JSON.stringify(acctObj, null, 2)}\n`);
}

function stripCodexAccountMcp(accountDir: string): void {
  const acctFile = join(accountDir, 'config.toml');
  if (!existsSync(acctFile)) return;
  const acctText = readFileSync(acctFile, 'utf8');
  const { nonMcpText, mcpText } = extractAndStripTomlMcp(acctText);
  if (mcpText === '') return;
  writePrivateFileIfChanged(acctFile, nonMcpText ? `${nonMcpText}\n` : '');
}

function stripOpenCodeAccountMcp(opencodeConfigDir: string): void {
  const acctFile = join(opencodeConfigDir, 'opencode.json');
  if (!existsSync(acctFile)) return;
  const acctObj = parseJsoncObject(readFileSync(acctFile, 'utf8'));
  if (acctObj === null || !('mcp' in acctObj)) return;
  const nextObj: Record<string, unknown> = { ...acctObj };
  delete nextObj.mcp;
  writePrivateFileIfChanged(acctFile, `${JSON.stringify(nextObj, null, 2)}\n`);
}

function syncAntigravityStoreSurface(
  home: string,
  store: string,
  effectiveHostHome: string,
  withinHostHome: boolean,
  linkConversations = true,
): void {
  ensureDir0700(join(store, 'antigravity-cli'));
  if (linkConversations) {
    const conversationsTarget = join(home, 'accounts', 'antigravity', '_shared', 'conversations');
    linkSharedHistorySubdir(conversationsTarget, join(store, 'antigravity-cli', 'conversations'));
  }

  if (!withinHostHome) return;

  linkFirstExisting(
    [
      join(effectiveHostHome, WORKSPACE_MARKERS.agentsDir, 'skills'),
      join(effectiveHostHome, '.gemini', 'skills'),
    ],
    join(store, 'skills'),
    'dir',
  );
  const hostAntigravityDir = join(effectiveHostHome, '.gemini', 'antigravity');
  if (existsSync(hostAntigravityDir)) {
    ensureSymlink(hostAntigravityDir, join(store, 'antigravity'), 'dir');
  }
  linkFirstExisting(
    [
      join(effectiveHostHome, WORKSPACE_MARKERS.agentsDir, 'AGENTS.md'),
      join(effectiveHostHome, '.gemini', 'GEMINI.md'),
    ],
    join(store, 'GEMINI.md'),
    'file',
  );
  linkFirstExisting(
    [
      join(effectiveHostHome, WORKSPACE_MARKERS.agentsDir, 'AGENTS.md'),
      join(effectiveHostHome, '.gemini', 'AGENTS.md'),
    ],
    join(store, 'AGENTS.md'),
    'file',
  );
}

function ensureInheritedSurfaceLinksInternal(
  home: string,
  vendor: OarRunnerAccountVendor,
  accountId: string,
  options: AccountEnvOptions | undefined,
  linkAntigravityConversations: boolean,
): void {
  const dir = accountDirFor(home, vendor, accountId);
  ensureDir0700(dir);
  const primaryEnv = accountDirectoryEnvFor(vendor);
  if (primaryEnv === null) return;
  const { effectiveHostHome, withinHostHome } = resolveHostContext(home, options);

  if (vendor === 'claude') {
    const projectsTarget = withinHostHome
      ? join(effectiveHostHome, '.claude', 'projects')
      : join(home, 'accounts', 'claude', '_shared', 'projects');
    linkSharedHistorySubdir(projectsTarget, join(dir, 'projects'));
    if (withinHostHome) {
      linkFirstExisting(
        [
          join(effectiveHostHome, WORKSPACE_MARKERS.agentsDir, 'skills'),
          join(effectiveHostHome, '.claude', 'skills'),
        ],
        join(dir, 'skills'),
        'dir',
      );
      linkFirstExisting(
        [
          join(effectiveHostHome, WORKSPACE_MARKERS.agentsDir, 'AGENTS.md'),
          join(effectiveHostHome, '.claude', 'CLAUDE.md'),
        ],
        join(dir, 'CLAUDE.md'),
        'file',
      );
    }
    return;
  }
  if (vendor === 'codex') {
    const sessionsTarget = withinHostHome
      ? join(effectiveHostHome, '.codex', 'sessions')
      : join(home, 'accounts', 'codex', '_shared', 'sessions');
    linkSharedHistorySubdir(sessionsTarget, join(dir, 'sessions'));
    if (withinHostHome) linkDotDirSkillsAndAgents(effectiveHostHome, dir, '.codex');
    return;
  }
  if (vendor === 'antigravity') {
    const store = antigravityOwnStoreDir(dir);
    if (existsSync(store)) {
      syncAntigravityStoreSurface(
        home,
        store,
        effectiveHostHome,
        withinHostHome,
        linkAntigravityConversations,
      );
    }
    return;
  }
  if (XDG_DIRECTORY_ENVS.has(primaryEnv)) {
    const dataDir = join(dir, 'data');
    const stateDir = join(dir, 'state');
    const configDir = join(dir, 'config');
    ensureDir0700(dataDir);
    ensureDir0700(stateDir);
    ensureDir0700(configDir);
    if (vendor !== 'devin' && withinHostHome) {
      const vendorConfigDir = join(configDir, vendor);
      ensureDir0700(vendorConfigDir);
      linkDotDirSkillsAndAgents(effectiveHostHome, vendorConfigDir, join('.config', vendor));
    }
    return;
  }
  if (!withinHostHome) return;
  const dotDir = primaryStoreDotDirFor(vendor);
  if (dotDir !== null) {
    const targetDir = dotDir.nestedUnderAccountDir ? join(dir, dotDir.hostDotDir) : dir;
    if (dotDir.nestedUnderAccountDir) ensureDir0700(targetDir);
    linkDotDirSkillsAndAgents(effectiveHostHome, targetDir, dotDir.hostDotDir);
  }
  if (vendor === 'codebuddy') {
    const hostMcpJson = join(effectiveHostHome, '.codebuddy', 'mcp.json');
    if (existsSync(hostMcpJson)) ensureSymlink(hostMcpJson, join(dir, 'mcp.json'), 'file');
  }
}

export function ensureAccountInheritedSurfaceLinks(
  home: string,
  vendor: OarRunnerAccountVendor,
  accountId: string,
  options?: AccountEnvOptions,
): void {
  ensureInheritedSurfaceLinksInternal(home, vendor, accountId, options, true);
}

export function accountDirFor(
  home: string,
  vendor: OarRunnerAccountVendor,
  accountId: string,
): string {
  return join(home, 'accounts', vendor, accountId);
}

export function antigravityOwnStoreDir(accountDir: string): string {
  return join(accountDir, '.gemini');
}

export function createAntigravityOwnStore(
  home: string,
  accountId: string,
  options?: AccountEnvOptions,
): void {
  const store = antigravityOwnStoreDir(accountDirFor(home, 'antigravity', accountId));
  ensureDir0700(store);
  const { effectiveHostHome, withinHostHome } = resolveHostContext(home, options);
  syncAntigravityStoreSurface(home, store, effectiveHostHome, withinHostHome, false);
}

function resolveAccountEnv(
  home: string,
  vendor: OarRunnerAccountVendor,
  accountId: string,
  options: AccountEnvOptions | undefined,
  linkAntigravityConversations: boolean,
): Record<string, string> {
  const dir = accountDirFor(home, vendor, accountId);
  ensureInheritedSurfaceLinksInternal(
    home,
    vendor,
    accountId,
    options,
    linkAntigravityConversations,
  );
  const primaryEnv = accountDirectoryEnvFor(vendor);
  if (primaryEnv === null) return {};
  if (vendor === 'antigravity') {
    const store = antigravityOwnStoreDir(dir);
    if (!existsSync(store)) {
      createAntigravityOwnStore(home, accountId, options);
      if (linkAntigravityConversations) {
        const { effectiveHostHome, withinHostHome } = resolveHostContext(home, options);
        syncAntigravityStoreSurface(home, store, effectiveHostHome, withinHostHome, true);
      }
    }
    return {
      [primaryEnv]: store,
      HOME: dirname(store),
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    };
  }
  if (XDG_DIRECTORY_ENVS.has(primaryEnv)) {
    const dataDir = join(dir, 'data');
    const stateDir = join(dir, 'state');
    const configDir = join(dir, 'config');
    if (vendor === 'opencode') stripOpenCodeAccountMcp(join(configDir, 'opencode'));
    return {
      XDG_DATA_HOME: dataDir,
      XDG_STATE_HOME: stateDir,
      XDG_CONFIG_HOME: configDir,
    };
  }
  if (vendor === 'claude') stripClaudeAccountMcp(dir);
  if (vendor === 'codex') stripCodexAccountMcp(dir);
  return { [primaryEnv]: dir };
}

export function accountProbeEnvFor(
  home: string,
  vendor: OarRunnerAccountVendor,
  accountId: string,
  options?: AccountEnvOptions,
): Record<string, string> {
  const env = resolveAccountEnv(home, vendor, accountId, options, false);
  return vendor === 'antigravity' && env.GEMINI_HOME !== undefined
    ? { ...env, HOME: dirname(env.GEMINI_HOME) }
    : env;
}

export function accountEnvFor(
  home: string,
  vendor: OarRunnerAccountVendor,
  accountId: string,
  options?: AccountEnvOptions,
): Record<string, string> {
  return resolveAccountEnv(home, vendor, accountId, options, true);
}
