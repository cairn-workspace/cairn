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
import { chmodPosixSync } from '@cairn/shared/posix-fs';

export interface AccountEnvOptions {
  readonly hostHome?: string;
}

export function ensureDir0700(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodPosixSync(dir, 0o700);
  } catch {}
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
  } catch {}
  if (current === content) {
    try {
      chmodPosixSync(filePath, 0o600);
    } catch {}
    return;
  }
  ensureDir0700(dirname(filePath));
  writeFileSync(filePath, content, { mode: 0o600 });
  try {
    chmodPosixSync(filePath, 0o600);
  } catch {}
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
  } catch {}
  try {
    symlinkSync(
      target,
      linkPath,
      type === 'dir' && process.platform === 'win32' ? 'junction' : type,
    );
  } catch {}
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

function syncClaudeMcpServersFromHost(hostHome: string, accountDir: string): void {
  const hostFile = join(hostHome, '.claude.json');
  const acctFile = join(accountDir, '.claude.json');
  let hostMcp: Record<string, unknown> | undefined;
  if (existsSync(hostFile)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(hostFile, 'utf8'));
      if (isPlainObject(parsed) && isPlainObject(parsed.mcpServers)) {
        hostMcp = parsed.mcpServers;
      }
    } catch {}
  }

  if (!existsSync(acctFile)) {
    if (hostMcp === undefined) return;
    writePrivateFileIfChanged(acctFile, `${JSON.stringify({ mcpServers: hostMcp }, null, 2)}\n`);
    return;
  }

  let acctObj: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(acctFile, 'utf8'));
    if (!isPlainObject(parsed)) return;
    acctObj = { ...parsed };
  } catch {
    return;
  }

  if (hostMcp !== undefined) {
    acctObj.mcpServers = hostMcp;
    writePrivateFileIfChanged(acctFile, `${JSON.stringify(acctObj, null, 2)}\n`);
  } else if ('mcpServers' in acctObj) {
    delete acctObj.mcpServers;
    writePrivateFileIfChanged(acctFile, `${JSON.stringify(acctObj, null, 2)}\n`);
  }
}

function syncCodexMcpTomlFromHost(hostHome: string, accountDir: string): void {
  const hostFile = join(hostHome, '.codex', 'config.toml');
  const acctFile = join(accountDir, 'config.toml');
  const hostText = existsSync(hostFile) ? readFileSync(hostFile, 'utf8') : '';
  const { mcpText: hostMcpText } = extractAndStripTomlMcp(hostText);

  if (!existsSync(acctFile)) {
    if (!hostMcpText) return;
    writePrivateFileIfChanged(acctFile, `${hostMcpText}\n`);
    return;
  }

  const acctText = readFileSync(acctFile, 'utf8');
  const { nonMcpText } = extractAndStripTomlMcp(acctText);
  const combined = [nonMcpText, hostMcpText].filter(Boolean).join('\n\n');
  writePrivateFileIfChanged(acctFile, combined ? `${combined}\n` : '');
}

function syncOpenCodeMcpFromHost(hostHome: string, opencodeConfigDir: string): void {
  const hostJsonc = join(hostHome, '.config', 'opencode', 'opencode.jsonc');
  const hostJson = join(hostHome, '.config', 'opencode', 'opencode.json');
  const hostFile = existsSync(hostJsonc) ? hostJsonc : existsSync(hostJson) ? hostJson : null;
  let hostMcp: Record<string, unknown> | undefined;
  if (hostFile !== null) {
    const parsed = parseJsoncObject(readFileSync(hostFile, 'utf8'));
    if (parsed !== null && isPlainObject(parsed.mcp)) {
      hostMcp = parsed.mcp;
    }
  }

  const acctFile = join(opencodeConfigDir, 'opencode.json');
  if (!existsSync(acctFile)) {
    if (hostMcp === undefined) return;
    writePrivateFileIfChanged(acctFile, `${JSON.stringify({ mcp: hostMcp }, null, 2)}\n`);
    return;
  }

  const acctObj = parseJsoncObject(readFileSync(acctFile, 'utf8'));
  if (acctObj === null) return;
  const nextObj: Record<string, unknown> = { ...acctObj };

  if (hostMcp !== undefined) {
    if (isPlainObject(hostMcp.servers)) {
      const existingMcp = isPlainObject(nextObj.mcp) ? { ...nextObj.mcp } : {};
      nextObj.mcp = { ...existingMcp, servers: hostMcp.servers };
    } else {
      nextObj.mcp = hostMcp;
    }
    writePrivateFileIfChanged(acctFile, `${JSON.stringify(nextObj, null, 2)}\n`);
  } else if ('mcp' in nextObj) {
    delete nextObj.mcp;
    writePrivateFileIfChanged(acctFile, `${JSON.stringify(nextObj, null, 2)}\n`);
  }
}

function syncAntigravityStoreSurface(
  home: string,
  store: string,
  effectiveHostHome: string,
  withinHostHome: boolean,
): void {
  ensureDir0700(join(store, 'antigravity-cli'));
  const conversationsTarget = withinHostHome
    ? join(effectiveHostHome, '.gemini', 'antigravity-cli', 'conversations')
    : join(home, 'accounts', 'antigravity', '_shared', 'conversations');
  linkSharedHistorySubdir(conversationsTarget, join(store, 'antigravity-cli', 'conversations'));

  if (!withinHostHome) return;

  linkFirstExisting(
    [join(effectiveHostHome, '.agents', 'skills'), join(effectiveHostHome, '.gemini', 'skills')],
    join(store, 'skills'),
    'dir',
  );
  const hostAntigravityDir = join(effectiveHostHome, '.gemini', 'antigravity');
  if (existsSync(hostAntigravityDir)) {
    ensureSymlink(hostAntigravityDir, join(store, 'antigravity'), 'dir');
  }
  linkFirstExisting(
    [
      join(effectiveHostHome, '.agents', 'AGENTS.md'),
      join(effectiveHostHome, '.gemini', 'GEMINI.md'),
    ],
    join(store, 'GEMINI.md'),
    'file',
  );
  linkFirstExisting(
    [
      join(effectiveHostHome, '.agents', 'AGENTS.md'),
      join(effectiveHostHome, '.gemini', 'AGENTS.md'),
    ],
    join(store, 'AGENTS.md'),
    'file',
  );
}

export function ensureAccountInheritedSurfaceLinks(
  home: string,
  vendor: OarRunnerAccountVendor,
  accountId: string,
  options?: AccountEnvOptions,
): void {
  const dir = accountDirFor(home, vendor, accountId);
  ensureDir0700(dir);
  const { effectiveHostHome, withinHostHome } = resolveHostContext(home, options);

  switch (vendor) {
    case 'claude': {
      const projectsTarget = withinHostHome
        ? join(effectiveHostHome, '.claude', 'projects')
        : join(home, 'accounts', 'claude', '_shared', 'projects');
      linkSharedHistorySubdir(projectsTarget, join(dir, 'projects'));
      if (withinHostHome) {
        linkFirstExisting(
          [
            join(effectiveHostHome, '.agents', 'skills'),
            join(effectiveHostHome, '.claude', 'skills'),
          ],
          join(dir, 'skills'),
          'dir',
        );
        linkFirstExisting(
          [
            join(effectiveHostHome, '.agents', 'AGENTS.md'),
            join(effectiveHostHome, '.claude', 'CLAUDE.md'),
          ],
          join(dir, 'CLAUDE.md'),
          'file',
        );
      }
      return;
    }
    case 'codex': {
      const sessionsTarget = withinHostHome
        ? join(effectiveHostHome, '.codex', 'sessions')
        : join(home, 'accounts', 'codex', '_shared', 'sessions');
      linkSharedHistorySubdir(sessionsTarget, join(dir, 'sessions'));
      if (withinHostHome) {
        linkFirstExisting(
          [
            join(effectiveHostHome, '.agents', 'skills'),
            join(effectiveHostHome, '.codex', 'skills'),
          ],
          join(dir, 'skills'),
          'dir',
        );
        linkFirstExisting(
          [
            join(effectiveHostHome, '.agents', 'AGENTS.md'),
            join(effectiveHostHome, '.codex', 'AGENTS.md'),
          ],
          join(dir, 'AGENTS.md'),
          'file',
        );
      }
      return;
    }
    case 'antigravity': {
      const store = antigravityOwnStoreDir(dir);
      if (existsSync(store)) {
        syncAntigravityStoreSurface(home, store, effectiveHostHome, withinHostHome);
      }
      return;
    }
    case 'doubao':
      return;
    case 'codebuddy': {
      if (withinHostHome) {
        linkFirstExisting(
          [
            join(effectiveHostHome, '.agents', 'skills'),
            join(effectiveHostHome, '.codebuddy', 'skills'),
          ],
          join(dir, 'skills'),
          'dir',
        );
        linkFirstExisting(
          [
            join(effectiveHostHome, '.agents', 'AGENTS.md'),
            join(effectiveHostHome, '.codebuddy', 'AGENTS.md'),
          ],
          join(dir, 'AGENTS.md'),
          'file',
        );
        const hostMcpJson = join(effectiveHostHome, '.codebuddy', 'mcp.json');
        if (existsSync(hostMcpJson)) {
          ensureSymlink(hostMcpJson, join(dir, 'mcp.json'), 'file');
        }
      }
      return;
    }
    default: {
      const dataDir = join(dir, 'data');
      const stateDir = join(dir, 'state');
      const configDir = join(dir, 'config');
      ensureDir0700(dataDir);
      ensureDir0700(stateDir);
      ensureDir0700(configDir);
      if (vendor === 'opencode' && withinHostHome) {
        const ocConfigDir = join(configDir, 'opencode');
        ensureDir0700(ocConfigDir);
        linkFirstExisting(
          [
            join(effectiveHostHome, '.agents', 'skills'),
            join(effectiveHostHome, '.config', 'opencode', 'skills'),
          ],
          join(ocConfigDir, 'skills'),
          'dir',
        );
        linkFirstExisting(
          [
            join(effectiveHostHome, '.agents', 'AGENTS.md'),
            join(effectiveHostHome, '.config', 'opencode', 'AGENTS.md'),
          ],
          join(ocConfigDir, 'AGENTS.md'),
          'file',
        );
      }
      return;
    }
  }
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
  syncAntigravityStoreSurface(home, store, effectiveHostHome, withinHostHome);
}

export function accountProbeEnvFor(
  home: string,
  vendor: OarRunnerAccountVendor,
  accountId: string,
  options?: AccountEnvOptions,
): Record<string, string> {
  const env = accountEnvFor(home, vendor, accountId, options);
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
  const dir = accountDirFor(home, vendor, accountId);
  ensureAccountInheritedSurfaceLinks(home, vendor, accountId, options);
  const { effectiveHostHome, withinHostHome } = resolveHostContext(home, options);

  switch (vendor) {
    case 'claude':
      if (withinHostHome) syncClaudeMcpServersFromHost(effectiveHostHome, dir);
      return { CLAUDE_CONFIG_DIR: dir };
    case 'codex':
      if (withinHostHome) syncCodexMcpTomlFromHost(effectiveHostHome, dir);
      return { CODEX_HOME: dir };
    case 'antigravity': {
      const store = antigravityOwnStoreDir(dir);
      return existsSync(store) ? { GEMINI_HOME: store, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' } : {};
    }
    case 'codebuddy':
      return { CODEBUDDY_CONFIG_DIR: dir };
    case 'doubao':
      return {};
    default: {
      const dataDir = join(dir, 'data');
      const stateDir = join(dir, 'state');
      const configDir = join(dir, 'config');
      if (vendor === 'opencode' && withinHostHome) {
        syncOpenCodeMcpFromHost(effectiveHostHome, join(configDir, 'opencode'));
      }
      return {
        XDG_DATA_HOME: dataDir,
        XDG_STATE_HOME: stateDir,
        XDG_CONFIG_HOME: configDir,
      };
    }
  }
}
