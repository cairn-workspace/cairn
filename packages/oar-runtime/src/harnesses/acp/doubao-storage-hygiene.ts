import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, posix, win32 } from 'node:path';
import { readEnvInsensitive } from './platform.js';

const DOUBAO_STORAGE_PRUNE_THRESHOLD_BYTES = 3 * 1024 * 1024;
const DOUBAO_STORAGE_TARGET_BYTES = 2 * 1024 * 1024;

const ACP_SESSION_KEY_PREFIXES = [
  'acp:session:',
  'acp:choices:',
  'acp:mutation-turn:',
  'acp:mutation-message:',
  'acp:question:',
  'acp:questions:',
  'acp:failed:',
] as const;

const ACP_CONVERSATION_KEY_PREFIXES = ['acp:conversation:', 'acp:failed-conversation:'] as const;

const ACP_SANDBOX_KEY_PREFIX = 'cli.acp-approval-required:sandbox-';
const CLI_LATEST_CONV_PREFIX = 'cli:latest-conv:';

interface DoubaoStorageFile {
  readonly raw: Record<string, unknown>;
  readonly values: Record<string, unknown>;
}

export interface DoubaoStoragePruneResult {
  readonly filesChecked: number;
  readonly filesPruned: number;
  readonly keysRemoved: number;
  readonly bytesFreed: number;
}

export function isDoubaoAcpAgent(agentId: string, command: string): boolean {
  if (agentId.trim().toLowerCase() === 'doubao') return true;
  return /^doubao(?:-cli)?(?:\.exe|\.cmd|\.bat)?$/i.test(basename(command));
}

export function resolveDoubaoLoginDir(
  env: Readonly<Record<string, string | undefined>> | undefined = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const get = (key: string): string | undefined =>
    env === undefined ? undefined : readEnvInsensitive(env, key);
  if (platform === 'win32') {
    const localAppData = get('LOCALAPPDATA');
    if (localAppData !== undefined) {
      return win32.join(localAppData, 'doubao_cli', 'doubao-cli-pc-login');
    }
    const home = get('USERPROFILE') ?? get('HOME') ?? homedir();
    return home
      ? win32.join(home, 'AppData', 'Local', 'doubao_cli', 'doubao-cli-pc-login')
      : undefined;
  }
  const home = get('HOME') ?? get('USERPROFILE') ?? homedir();
  if (!home) return undefined;
  if (platform === 'darwin') {
    return posix.join(home, 'Library', 'Application Support', 'doubao_cli', 'doubao-cli-pc-login');
  }
  const xdgDataHome = get('XDG_DATA_HOME');
  const baseDir = xdgDataHome ?? posix.join(home, '.local', 'share');
  return posix.join(baseDir, 'doubao_cli', 'doubao-cli-pc-login');
}

function listDoubaoStorageFiles(
  env: Readonly<Record<string, string | undefined>> | undefined,
  platform: NodeJS.Platform,
): string[] {
  const loginDir = resolveDoubaoLoginDir(env, platform);
  if (loginDir === undefined) return [];
  let entries: string[];
  try {
    entries = readdirSync(loginDir);
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const candidate = join(loginDir, entry, 'db_storage.json');
    try {
      if (statSync(candidate).isFile()) files.push(candidate);
    } catch {}
  }
  return files;
}

function parseStorageFile(raw: string): DoubaoStorageFile | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const values = record.values;
  if (values === null || typeof values !== 'object' || Array.isArray(values)) return undefined;
  return { raw: record, values: values as Record<string, unknown> };
}

function writeStorageAtomically(filePath: string, payload: string): boolean {
  const tmpPath = `${filePath}.cairn-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, payload, 'utf8');
    renameSync(tmpPath, filePath);
    return true;
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      return false;
    }
    return false;
  }
}

function extractConversationIdFromSession(rawValue: unknown): string | undefined {
  if (typeof rawValue !== 'string') return undefined;
  try {
    const parsed = JSON.parse(rawValue) as Record<string, unknown>;
    return typeof parsed.conversationId === 'string' && parsed.conversationId !== ''
      ? parsed.conversationId
      : undefined;
  } catch {
    return undefined;
  }
}

function extractWorkspaceFromLatestConv(rawValue: unknown): string | undefined {
  if (typeof rawValue !== 'string') return undefined;
  try {
    const parsed = JSON.parse(rawValue) as Record<string, unknown>;
    return typeof parsed.workspace === 'string' && parsed.workspace !== ''
      ? parsed.workspace
      : undefined;
  } catch {
    return undefined;
  }
}

function collectPreservedConversations(
  values: Record<string, unknown>,
  preserveSessionIds: ReadonlySet<string>,
): Set<string> {
  const preservedConvs = new Set<string>();
  for (const sessionId of preserveSessionIds) {
    const convId = extractConversationIdFromSession(values[`acp:session:${sessionId}`]);
    if (convId !== undefined) preservedConvs.add(convId);
  }
  for (const [key, val] of Object.entries(values)) {
    if (
      key.startsWith('acp:conversation:') &&
      typeof val === 'string' &&
      preserveSessionIds.has(val)
    ) {
      preservedConvs.add(key.slice('acp:conversation:'.length));
    }
  }
  return preservedConvs;
}

function shouldPruneAcpKey(
  key: string,
  val: unknown,
  preserveSessionIds: ReadonlySet<string>,
  preserveConvIds: ReadonlySet<string>,
): boolean {
  for (const prefix of ACP_SESSION_KEY_PREFIXES) {
    if (key.startsWith(prefix)) {
      const id = key.slice(prefix.length);
      return !preserveSessionIds.has(id);
    }
  }
  for (const prefix of ACP_CONVERSATION_KEY_PREFIXES) {
    if (key.startsWith(prefix)) {
      const convId = key.slice(prefix.length);
      return (
        !preserveConvIds.has(convId) && !(typeof val === 'string' && preserveSessionIds.has(val))
      );
    }
  }
  return key.startsWith(ACP_SANDBOX_KEY_PREFIX);
}

export function pruneDoubaoAcpStorageIfNeeded(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly thresholdBytes?: number;
  readonly targetBytes?: number;
  readonly preserveSessionIds?: ReadonlySet<string>;
}): DoubaoStoragePruneResult {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const thresholdBytes = options?.thresholdBytes ?? DOUBAO_STORAGE_PRUNE_THRESHOLD_BYTES;
  const targetBytes = options?.targetBytes ?? DOUBAO_STORAGE_TARGET_BYTES;
  const preserveSessionIds = options?.preserveSessionIds ?? new Set<string>();
  const files = listDoubaoStorageFiles(env, platform);
  let filesPruned = 0;
  let keysRemoved = 0;
  let bytesFreed = 0;

  for (const filePath of files) {
    let beforeSize: number;
    try {
      beforeSize = statSync(filePath).size;
    } catch {
      continue;
    }
    if (beforeSize < thresholdBytes) continue;
    let raw: string;
    try {
      raw = readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    const parsed = parseStorageFile(raw);
    if (parsed === undefined) continue;

    const preserveConvIds = collectPreservedConversations(parsed.values, preserveSessionIds);
    const nextValues: Record<string, unknown> = {};
    const remainingLatestConvKeys: string[] = [];
    let removedHere = 0;

    for (const [key, val] of Object.entries(parsed.values)) {
      if (shouldPruneAcpKey(key, val, preserveSessionIds, preserveConvIds)) {
        removedHere += 1;
        continue;
      }
      if (key.startsWith(CLI_LATEST_CONV_PREFIX)) {
        const workspace = extractWorkspaceFromLatestConv(val);
        if (workspace !== undefined && !existsSync(workspace)) {
          removedHere += 1;
          continue;
        }
        remainingLatestConvKeys.push(key);
      }
      nextValues[key] = val;
    }

    let serialized = JSON.stringify({ ...parsed.raw, values: nextValues });
    if (Buffer.byteLength(serialized, 'utf8') > targetBytes && remainingLatestConvKeys.length > 0) {
      for (const key of remainingLatestConvKeys) {
        delete nextValues[key];
        removedHere += 1;
      }
      serialized = JSON.stringify({ ...parsed.raw, values: nextValues });
    }

    if (removedHere === 0) continue;
    const afterSize = Buffer.byteLength(serialized, 'utf8');
    if (afterSize >= beforeSize) continue;
    if (writeStorageAtomically(filePath, serialized)) {
      filesPruned += 1;
      keysRemoved += removedHere;
      bytesFreed += beforeSize - afterSize;
    }
  }

  return { filesChecked: files.length, filesPruned, keysRemoved, bytesFreed };
}

export function cleanupDoubaoProbeSession(options: {
  readonly sessionId: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
}): number {
  const sessionId = options.sessionId.trim();
  if (sessionId === '') return 0;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const files = listDoubaoStorageFiles(env, platform);
  let totalRemoved = 0;

  for (const filePath of files) {
    let raw: string;
    try {
      raw = readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    const parsed = parseStorageFile(raw);
    if (parsed === undefined) continue;
    const values = { ...parsed.values };
    const convIds = new Set<string>();
    const sessionConvId = extractConversationIdFromSession(values[`acp:session:${sessionId}`]);
    if (sessionConvId !== undefined) convIds.add(sessionConvId);

    let removedHere = 0;
    for (const prefix of ACP_SESSION_KEY_PREFIXES) {
      const key = `${prefix}${sessionId}`;
      if (key in values) {
        delete values[key];
        removedHere += 1;
      }
    }
    for (const [key, val] of Object.entries(values)) {
      if (key.startsWith('acp:conversation:') && val === sessionId) {
        convIds.add(key.slice('acp:conversation:'.length));
        delete values[key];
        removedHere += 1;
      }
    }
    for (const convId of convIds) {
      for (const prefix of ACP_CONVERSATION_KEY_PREFIXES) {
        const key = `${prefix}${convId}`;
        if (key in values) {
          delete values[key];
          removedHere += 1;
        }
      }
    }
    if (removedHere === 0) continue;
    const serialized = JSON.stringify({ ...parsed.raw, values });
    if (writeStorageAtomically(filePath, serialized)) {
      totalRemoved += removedHere;
    }
  }

  return totalRemoved;
}

export function isDoubaoStorageOverflowError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  const lower = text.toLowerCase();
  return (
    (lower.includes('-32603') || lower.includes('internal error')) &&
    lower.includes('invalid argument')
  );
}

export function formatDoubaoStorageOverflowHint(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
}): string {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const files = listDoubaoStorageFiles(env, platform);
  let largestPath: string | undefined;
  let largestSize = 0;
  for (const filePath of files) {
    try {
      const size = statSync(filePath).size;
      if (size > largestSize) {
        largestSize = size;
        largestPath = filePath;
      }
    } catch {}
  }
  if (largestPath !== undefined && largestSize >= DOUBAO_STORAGE_PRUNE_THRESHOLD_BYTES) {
    const mb = (largestSize / (1024 * 1024)).toFixed(2);
    return `Doubao CLI ShellAPIStorage db_storage.json (${largestPath}) is ${mb} MiB, near its 4 MiB hard limit; prune stale entries or re-authenticate Doubao CLI`;
  }
  return 'Doubao CLI session/new returned -32603 invalid argument (often caused by ShellAPIStorage db_storage.json reaching its 4 MiB hard limit)';
}
