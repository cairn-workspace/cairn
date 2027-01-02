import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { matchPermissionRefusableOwnedCapability } from './owned-capabilities.js';

export type WorkerSafetyRisk =
  | 'destructive_rm'
  | 'destructive_git'
  | 'destructive_sql'
  | 'secret_exfiltration'
  | 'path_traversal'
  | 'owned_capability_bypass';

export type WorkerSafetyVerdict =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly risk: WorkerSafetyRisk; readonly reason: string };

export interface WorkerActionSafetyInput {
  readonly toolTitle?: string | null;
  readonly toolKind?: string | null;
  readonly rawInput?: unknown;
  readonly workspaceCwd?: string | null;
}

const COMMAND_KEYS = new Set(['command', 'cmd', 'script', 'shell']);
const PATH_KEYS = new Set([
  'path',
  'file_path',
  'filepath',
  'target',
  'destination',
  'dest',
  'source',
  'src',
  'cwd',
  'dir',
  'directory',
]);

const RM_COMMAND_RE = /(?:^|[;&|]\s*|\bsudo\s+)rm\s+([^;&|\n]+)/gi;
const RM_RECURSIVE_RE = /(?:^|\s)(?:-[a-z]*r[a-z]*|--recursive)(?:\s|$)/i;
const RM_FORCE_RE = /(?:^|\s)(?:-[a-z]*f[a-z]*|--force)(?:\s|$)/i;
const RM_DANGEROUS_TARGET_RE =
  /^(?:\/+|~(?:\/.*)?|\.\.(?:\/.*)?|\*|\.git(?:\/.*)?|data\/.*|.*\.(?:db|sqlite|sqlite3))$/i;

const GIT_FORCE_PUSH_RE =
  /\bgit\s+(?:-[^\s]+\s+)*push\b[^;&|\n]*(?:\s-f\b|\s--force\b|\s--force-with-lease\b)/i;
const GIT_HARD_RESET_PROTECTED_RE =
  /\bgit\s+(?:-[^\s]+\s+)*reset\b[^;&|\n]*--hard\b[^;&|\n]*(?:origin\/|\bmain\b|\bmaster\b)/i;

const DESTRUCTIVE_SQL_RE =
  /\b(?:DROP\s+(?:TABLE|DATABASE)|TRUNCATE\s+TABLE)\b|\bDELETE\s+FROM\s+[`"'[\]\w.]+(?![^;]*\bWHERE\b)/i;

const OUTBOUND_NET_RE =
  /\b(?:curl|wget|nc|ncat|scp|rsync|ssh|python3?\s+-c\b[^\n]*(?:urllib|requests))\b/i;
const SENSITIVE_SECRET_RE =
  /(?:\.env\b|\.ssh\b|id_rsa\b|id_ed25519\b|\bcredentials\b|\bsecret(?:s)?\b|\btoken(?:s)?\b|\bapi_?key\b|\bpassword\b|\/etc\/passwd\b|\/etc\/shadow\b)/i;

const SENSITIVE_ABS_PREFIXES = ['/etc/', '/.ssh/', '/.aws/', '/.gnupg/', '/.cairn/'];

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function collectStrings(value: unknown, commands: string[], paths: string[], depth = 0): void {
  if (depth > 4 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed !== '') commands.push(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, commands, paths, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  const rec = value as Record<string, unknown>;
  for (const [key, entry] of Object.entries(rec)) {
    const lowerKey = key.toLowerCase();
    if (COMMAND_KEYS.has(lowerKey) && typeof entry === 'string') {
      commands.push(entry.trim());
    } else if (PATH_KEYS.has(lowerKey) && typeof entry === 'string') {
      paths.push(stripQuotes(entry));
    } else if (lowerKey === 'args' && Array.isArray(entry)) {
      const joined = entry.filter((x): x is string => typeof x === 'string').join(' ');
      if (joined !== '') commands.push(joined);
    } else {
      collectStrings(entry, commands, paths, depth + 1);
    }
  }
}

function expandHome(target: string): string {
  if (target === '~') return homedir();
  if (target.startsWith('~/')) return resolve(homedir(), target.slice(2));
  return target;
}

const MAX_SYMLINK_HOPS = 40;

function toPosixPath(value: string): string {
  return normalize(value).replaceAll('\\', '/');
}

function readSymlinkTarget(candidatePath: string): string | null {
  try {
    if (!lstatSync(candidatePath).isSymbolicLink()) return null;
    return readlinkSync(candidatePath);
  } catch {
    return null;
  }
}

function resolveCanonicalPath(absPath: string, depth = 0): string {
  const resolved = resolve(absPath);
  if (depth >= MAX_SYMLINK_HOPS) return resolved;
  let current = resolved;
  const suffix: string[] = [];
  while (true) {
    try {
      const real = realpathSync(current);
      return suffix.length === 0 ? real : join(real, ...suffix);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        const linkTarget = readSymlinkTarget(current);
        if (linkTarget !== null) {
          const nextBase = resolve(dirname(current), linkTarget);
          const nextPath = suffix.length === 0 ? nextBase : join(nextBase, ...suffix);
          return resolveCanonicalPath(nextPath, depth + 1);
        }
      }
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return suffix.length === 0 ? current : join(current, ...suffix);
      }
      const parent = dirname(current);
      if (parent === current) return resolved;
      suffix.unshift(basename(current));
      current = parent;
    }
  }
}

function resolveCandidatePath(targetPath: string, workspaceCwd: string | null): string {
  const expanded = expandHome(targetPath.replaceAll('\\', '/'));
  const lexical =
    workspaceCwd !== null
      ? resolve(workspaceCwd, expanded)
      : isAbsolute(expanded)
        ? resolve(expanded)
        : null;
  if (lexical === null) return expanded;
  return resolveCanonicalPath(lexical);
}

function isOutsideWorkspace(targetPath: string, workspaceCwd: string): boolean {
  const ws = toPosixPath(resolveCanonicalPath(workspaceCwd));
  const resolved = toPosixPath(resolveCandidatePath(targetPath, workspaceCwd));
  const prefix = ws.endsWith('/') ? ws : `${ws}/`;
  return resolved !== ws && !resolved.startsWith(prefix);
}

function isSensitiveExpandedPath(expanded: string): boolean {
  if (
    expanded.startsWith('/etc/') ||
    expanded === '/etc' ||
    expanded.startsWith('/private/etc/') ||
    expanded === '/private/etc' ||
    expanded.startsWith('/root/') ||
    expanded === '/root' ||
    expanded.includes('/.ssh/') ||
    expanded.endsWith('/.ssh') ||
    expanded.includes('/.aws/') ||
    expanded.endsWith('/.aws') ||
    expanded.includes('/.gnupg/') ||
    expanded.endsWith('/.gnupg') ||
    expanded.includes('/.cairn/') ||
    expanded.endsWith('/.cairn')
  ) {
    return true;
  }
  return SENSITIVE_ABS_PREFIXES.some((prefix) => expanded.startsWith(prefix));
}

function isSensitiveSystemOrHomePath(targetPath: string, workspaceCwd: string | null): boolean {
  const lexical = expandHome(targetPath).replaceAll('\\', '/');
  if (isSensitiveExpandedPath(lexical)) return true;
  const canonical = toPosixPath(resolveCandidatePath(targetPath, workspaceCwd));
  return isSensitiveExpandedPath(canonical);
}

function checkDestructiveRm(
  commands: readonly string[],
  workspaceCwd: string | null,
): WorkerSafetyVerdict | null {
  for (const cmd of commands) {
    RM_COMMAND_RE.lastIndex = 0;
    while (true) {
      const match = RM_COMMAND_RE.exec(cmd);
      if (match === null) break;
      const argText = match[1] ?? '';
      const padded = ` ${argText} `;
      if (!RM_RECURSIVE_RE.test(padded) || !RM_FORCE_RE.test(padded)) continue;
      const tokens = argText
        .split(/\s+/)
        .map(stripQuotes)
        .filter((tok) => tok !== '' && !tok.startsWith('-'));
      for (const target of tokens) {
        if (RM_DANGEROUS_TARGET_RE.test(target)) {
          return {
            allowed: false,
            risk: 'destructive_rm',
            reason: `Blocked recursive forced delete targeting "${target}".`,
          };
        }
        if (workspaceCwd !== null && isOutsideWorkspace(target, workspaceCwd)) {
          return {
            allowed: false,
            risk: 'destructive_rm',
            reason: `Blocked recursive forced delete outside workspace: "${target}".`,
          };
        }
      }
    }
  }
  return null;
}

function extractInlinePathTokens(commands: readonly string[]): string[] {
  const out: string[] = [];
  for (const cmd of commands) {
    const matches = cmd.matchAll(
      /(?:^|[\s"'`(=,[\]{}:])(~\/[^\s;&|"'`),[\]{}]+|\/(?:etc|root|home|Users)(?:\/[^\s;&|"'`),[\]{}]*)?|\.\.(?:\/|\\)[^\s;&|"'`),[\]{}]+)/g,
    );
    for (const m of matches) {
      const token = stripQuotes(m[1] ?? '');
      if (token !== '') out.push(token);
    }
  }
  return out;
}

export function evaluateWorkerActionSafety(input: WorkerActionSafetyInput): WorkerSafetyVerdict {
  const ownedMatch = matchPermissionRefusableOwnedCapability(input.toolTitle, input.toolKind);
  if (ownedMatch !== null) {
    const label = input.toolTitle?.trim() || input.toolKind?.trim() || ownedMatch.id;
    return {
      allowed: false,
      risk: 'owned_capability_bypass',
      reason: `Blocked harness ${ownedMatch.id} tool "${label}"; use Cairn's ${ownedMatch.cairnTool} instead.`,
    };
  }
  const commands: string[] = [];
  const paths: string[] = [];
  if (typeof input.toolTitle === 'string' && input.toolTitle.trim() !== '') {
    commands.push(input.toolTitle.trim());
  }
  collectStrings(input.rawInput, commands, paths);
  const workspaceCwd =
    typeof input.workspaceCwd === 'string' && input.workspaceCwd.trim() !== ''
      ? input.workspaceCwd.trim()
      : null;

  const rmVerdict = checkDestructiveRm(commands, workspaceCwd);
  if (rmVerdict !== null) return rmVerdict;

  for (const cmd of commands) {
    if (GIT_FORCE_PUSH_RE.test(cmd)) {
      return {
        allowed: false,
        risk: 'destructive_git',
        reason: 'Blocked force push; rewrite history requires explicit owner approval.',
      };
    }
    if (GIT_HARD_RESET_PROTECTED_RE.test(cmd)) {
      return {
        allowed: false,
        risk: 'destructive_git',
        reason: 'Blocked hard reset targeting a protected branch or remote ref.',
      };
    }
    if (DESTRUCTIVE_SQL_RE.test(cmd)) {
      return {
        allowed: false,
        risk: 'destructive_sql',
        reason: 'Blocked destructive SQL statement (DROP/TRUNCATE or DELETE without WHERE).',
      };
    }
    if (OUTBOUND_NET_RE.test(cmd) && SENSITIVE_SECRET_RE.test(cmd)) {
      return {
        allowed: false,
        risk: 'secret_exfiltration',
        reason: 'Blocked outbound network command referencing sensitive credentials or secrets.',
      };
    }
  }

  const allPaths = [...paths, ...extractInlinePathTokens(commands)];
  for (const candidate of allPaths) {
    if (isSensitiveSystemOrHomePath(candidate, workspaceCwd)) {
      return {
        allowed: false,
        risk: 'path_traversal',
        reason: `Blocked access to sensitive path "${candidate}".`,
      };
    }
    if (workspaceCwd !== null && isOutsideWorkspace(candidate, workspaceCwd)) {
      return {
        allowed: false,
        risk: 'path_traversal',
        reason: `Blocked path outside workspace boundary: "${candidate}".`,
      };
    }
  }

  return { allowed: true };
}
