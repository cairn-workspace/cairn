import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { HostToolDefinition } from '@cairn/oar-runtime';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { project } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';

export const COORDINATOR_REPO_READ_TIMEOUT_MS = 2000;
const MAX_READ_BYTES = 16 * 1024;
const SKIP_DIRS: readonly string[] = [
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  '.venv',
  '__pycache__',
];

function strArg(raw: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = raw[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function numArg(raw: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const value = raw[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function resolveProjectRepoRoot(db: Db, teamId: string, projectId: string | undefined): string {
  if (!projectId) {
    throw new HttpError(400, 'Repository read tool requires an active projectId');
  }
  const proj = db
    .select({ id: project.id, localPath: project.localPath })
    .from(project)
    .where(and(eq(project.teamId, teamId), eq(project.id, projectId)))
    .get();
  const repoRoot = proj?.localPath?.trim();
  if (!repoRoot || !existsSync(repoRoot)) {
    throw new HttpError(404, 'Project local repository path is not available on this host');
  }
  return realpathSync(repoRoot);
}

function assertRelativePath(reqPath: string, toolName: string): void {
  if (isAbsolute(reqPath) || reqPath.split(/[\\/]/).includes('..')) {
    throw new HttpError(400, `${toolName} path must stay relative inside repository root`);
  }
}

export function buildCoordinatorRepoReadTools(deps: {
  readonly db: Db;
  readonly teamId: string;
  readonly projectId?: string | undefined;
}): HostToolDefinition[] {
  return [
    {
      name: 'read_repo_file',
      description:
        'Read a UTF-8 file inside the active project repository root (read-only, 2s timeout). Strictly reserved for pure Q&A or multi-module breakdown; never call before dispatching a concrete coding task.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          projectId: { type: 'string' },
          startLine: { type: 'number' },
          maxLines: { type: 'number' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const reqPath = strArg(args, 'path');
        if (!reqPath) throw new HttpError(400, 'read_repo_file requires path');
        assertRelativePath(reqPath, 'read_repo_file');
        const deadline = Date.now() + COORDINATOR_REPO_READ_TIMEOUT_MS;
        const rootReal = resolveProjectRepoRoot(
          deps.db,
          deps.teamId,
          strArg(args, 'projectId') ?? deps.projectId,
        );
        const candidate = resolve(rootReal, reqPath);
        if (!existsSync(candidate)) throw new HttpError(404, `File not found: ${reqPath}`);
        const targetReal = realpathSync(candidate);
        const rel = relative(rootReal, targetReal);
        if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
          throw new HttpError(403, 'Path escapes repository root');
        }
        if (!statSync(targetReal).isFile()) {
          throw new HttpError(400, 'Target path is not a regular file');
        }
        if (Date.now() > deadline) {
          throw new HttpError(504, 'read_repo_file timed out (2s limit)');
        }
        const allLines = readFileSync(targetReal, 'utf8').split(/\r?\n/);
        const startLine = Math.max(1, Math.floor(numArg(args, 'startLine') ?? 1));
        const maxLines = Math.min(400, Math.max(1, Math.floor(numArg(args, 'maxLines') ?? 200)));
        const slice = allLines.slice(startLine - 1, startLine - 1 + maxLines);
        let content = slice.join('\n');
        const truncated =
          startLine - 1 + slice.length < allLines.length || content.length > MAX_READ_BYTES;
        if (content.length > MAX_READ_BYTES) content = content.slice(0, MAX_READ_BYTES);
        return { ok: true, path: rel, startLine, totalLines: allLines.length, truncated, content };
      },
    },
    {
      name: 'list_repo_tree',
      description:
        'List files inside the active project repository root (read-only, 2s timeout). Strictly reserved for pure Q&A or multi-module breakdown; never call before dispatching a concrete coding task.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          projectId: { type: 'string' },
          maxDepth: { type: 'number' },
          maxEntries: { type: 'number' },
        },
        additionalProperties: false,
      },
      invoke: async (args) => {
        const subPath = strArg(args, 'path') ?? '';
        if (subPath !== '') assertRelativePath(subPath, 'list_repo_tree');
        const deadline = Date.now() + COORDINATOR_REPO_READ_TIMEOUT_MS;
        const rootReal = resolveProjectRepoRoot(
          deps.db,
          deps.teamId,
          strArg(args, 'projectId') ?? deps.projectId,
        );
        const startDir = subPath === '' ? rootReal : resolve(rootReal, subPath);
        if (!existsSync(startDir)) throw new HttpError(404, `Directory not found: ${subPath}`);
        const startReal = realpathSync(startDir);
        const startRel = relative(rootReal, startReal);
        if (startRel.startsWith('..') || isAbsolute(startRel)) {
          throw new HttpError(403, 'Path escapes repository root');
        }
        const maxDepth = Math.min(5, Math.max(1, Math.floor(numArg(args, 'maxDepth') ?? 3)));
        const maxEntries = Math.min(
          400,
          Math.max(1, Math.floor(numArg(args, 'maxEntries') ?? 200)),
        );
        const entries: string[] = [];
        let truncated = false;
        const walk = (dir: string, depth: number): void => {
          if (depth > maxDepth || entries.length >= maxEntries || Date.now() > deadline) {
            if (entries.length >= maxEntries || Date.now() > deadline) truncated = true;
            return;
          }
          let items: import('node:fs').Dirent[];
          try {
            items = readdirSync(dir, { withFileTypes: true });
          } catch {
            return;
          }
          items.sort((a, b) => String(a.name).localeCompare(String(b.name)));
          for (const item of items) {
            if (entries.length >= maxEntries || Date.now() > deadline) {
              truncated = true;
              return;
            }
            const name = String(item.name);
            if (item.isDirectory() && SKIP_DIRS.includes(name)) continue;
            const full = join(dir, name);
            if (item.isDirectory()) walk(full, depth + 1);
            else entries.push(relative(rootReal, full));
          }
        };
        walk(startReal, 1);
        return { ok: true, root: startRel || '.', entries, truncated };
      },
    },
  ];
}
