import type { Db } from '../../db/client.js';
import {
  acquireWorkerScopeLease,
  listActiveWorkerScopeLeases,
  normalizeScopePath,
  reportWorkerTouchedFiles,
  type TouchedFileOverlapAlert,
} from './worker-scope-leases.js';

const FILE_MUTATION_TOOLS: ReadonlySet<string> = new Set([
  'edit',
  'write',
  'multiedit',
  'notebookedit',
  'apply_patch',
  'patch',
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'create_file',
  'delete_file',
  'files_write',
  'files_patch',
  'files_delete',
  'str_replace_editor',
  'str_replace_based_edit_tool',
  'write_to_file',
]);

const SINGLE_PATH_KEYS = ['file_path', 'filePath', 'path', 'target_file', 'TargetFile'] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readFirstString(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim() !== '') return val.trim();
  }
  return null;
}

function extractToolName(payload: Record<string, unknown>): string | null {
  const direct = readFirstString(payload, ['name', 'toolName', 'tool_name']);
  if (direct !== null) return direct;
  const tool = payload.tool;
  if (typeof tool === 'string' && tool.trim() !== '') return tool.trim();
  const toolObj = asRecord(tool);
  if (toolObj !== null) {
    const nested = readFirstString(toolObj, ['name', 'toolName', 'tool_name']);
    if (nested !== null) return nested;
  }
  for (const key of ['toolCall', 'tool_call', 'call']) {
    const nested = asRecord(payload[key]);
    if (nested !== null) {
      const name = readFirstString(nested, ['name', 'toolName', 'tool_name']);
      if (name !== null) return name;
    }
  }
  return null;
}

function extractToolInputContainers(payload: Record<string, unknown>): Record<string, unknown>[] {
  const containers: Record<string, unknown>[] = [];
  const pushNested = (obj: Record<string, unknown>) => {
    for (const key of ['input', 'arguments', 'args', 'params']) {
      const candidate = asRecord(obj[key]);
      if (candidate !== null) containers.push(candidate);
    }
  };
  pushNested(payload);
  for (const key of ['toolCall', 'tool_call', 'call']) {
    const nested = asRecord(payload[key]);
    if (nested !== null) {
      pushNested(nested);
      containers.push(nested);
    }
  }
  containers.push(payload);
  return containers;
}

function safeNormalizeStreamScope(raw: string): string {
  try {
    return normalizeScopePath(raw);
  } catch {
    return '';
  }
}

function toRelativeRepoPath(rawPath: string, workspaceRoot?: string | null): string {
  const cleaned = rawPath.trim().replaceAll('\\', '/');
  if (cleaned === '') return '';
  const root = workspaceRoot?.trim().replaceAll('\\', '/').replace(/\/+$/, '') ?? '';
  if (root !== '' && cleaned.startsWith(`${root}/`)) {
    return safeNormalizeStreamScope(cleaned.slice(root.length + 1));
  }
  if (cleaned.startsWith('/')) return '';
  return safeNormalizeStreamScope(cleaned);
}

function collectPathsFromContainer(
  container: Record<string, unknown>,
  workspaceRoot: string | null | undefined,
  out: Set<string>,
): void {
  for (const key of SINGLE_PATH_KEYS) {
    const val = container[key];
    if (typeof val === 'string') {
      const rel = toRelativeRepoPath(val, workspaceRoot);
      if (rel !== '') out.add(rel);
    }
  }
  for (const key of ['paths', 'touchedFiles', 'changedFiles']) {
    const list = container[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item !== 'string') continue;
      const rel = toRelativeRepoPath(item, workspaceRoot);
      if (rel !== '') out.add(rel);
    }
  }
  const files = container.files;
  if (Array.isArray(files)) {
    for (const item of files) {
      if (typeof item === 'string') {
        const rel = toRelativeRepoPath(item, workspaceRoot);
        if (rel !== '') out.add(rel);
        continue;
      }
      const rec = asRecord(item);
      if (rec === null) continue;
      const raw = readFirstString(rec, SINGLE_PATH_KEYS);
      if (raw !== null) {
        const rel = toRelativeRepoPath(raw, workspaceRoot);
        if (rel !== '') out.add(rel);
      }
    }
  }
}

function extractTouchedFilesFromStreamRecord(
  record: { readonly kind: string; readonly payload: unknown },
  workspaceRoot?: string | null,
): readonly string[] {
  const payload = asRecord(record.payload);
  if (payload === null) return [];
  const out = new Set<string>();
  if (record.kind === 'lifecycle') {
    collectPathsFromContainer(payload, workspaceRoot, out);
    return [...out];
  }
  if (record.kind !== 'tool_use' && record.kind !== 'tool_call' && record.kind !== 'tool') {
    return [];
  }
  const toolName = extractToolName(payload);
  if (toolName === null || !FILE_MUTATION_TOOLS.has(toolName.toLowerCase())) {
    return [];
  }
  for (const container of extractToolInputContainers(payload)) {
    collectPathsFromContainer(container, workspaceRoot, out);
  }
  return [...out];
}

export function processWorkerStreamTouchedFiles(input: {
  readonly db: Db;
  readonly teamId: string;
  readonly repo: string | null;
  readonly sessionId: string;
  readonly records: readonly { readonly kind: string; readonly payload: unknown }[];
  readonly workspaceRoot?: string | null;
  readonly now?: number;
}): readonly TouchedFileOverlapAlert[] {
  if (input.repo === null || input.repo.trim() === '' || input.records.length === 0) return [];
  const files = new Set<string>();
  for (const record of input.records) {
    for (const file of extractTouchedFilesFromStreamRecord(record, input.workspaceRoot)) {
      files.add(file);
    }
  }
  if (files.size === 0) return [];
  const fileList = [...files];
  const hasLease = listActiveWorkerScopeLeases(input.db, input.teamId).some(
    (lease) => lease.sessionId === input.sessionId,
  );
  if (!hasLease) {
    acquireWorkerScopeLease(input.db, {
      sessionId: input.sessionId,
      teamId: input.teamId,
      repo: input.repo,
      plannedScopes: fileList,
      parkOnCollision: false,
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
  }
  return reportWorkerTouchedFiles(input.db, {
    sessionId: input.sessionId,
    teamId: input.teamId,
    repo: input.repo,
    files: fileList,
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
}

export function formatTouchedFileOverlapAlert(alert: TouchedFileOverlapAlert): string {
  return `Worker ${alert.sessionId} touched files already edited by ${alert.otherSessionId} in ${alert.repo}: ${alert.overlappingFiles.join(', ')}`;
}
