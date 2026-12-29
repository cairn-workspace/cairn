import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ATTACHMENT_MAX_BYTES } from '@cairn/shared';
import { attachOarWorkerFile } from '../conversations/agent-attachments.js';
import type { MachineDeps } from '../machines/machines.js';

const ALLOWED_EXTENSIONS: readonly string[] = [
  '.html',
  '.htm',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.svg',
  '.pdf',
  '.md',
];

const FILE_URI_MD_RE = /\[([^\]]+)\]\((file:\/\/[^)\s]+)\)/gi;
const BARE_FILE_URI_RE = /file:\/\/[^\s<>()'"`\]]+/gi;
const LOCAL_PATH_RE =
  /(?:^|[\s(`'"[（])((?:\.{0,2}\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.(?:html?|png|jpe?g|webp|gif|svg|pdf|md))(?=$|[\s)`'",.;:!?\]]|）)/gi;

function isInsideWorkspace(workspaceRoot: string, resolvedPath: string): boolean {
  return resolvedPath === workspaceRoot || resolvedPath.startsWith(`${workspaceRoot}${sep}`);
}

function tryIngestPath(
  deps: Pick<MachineDeps, 'db' | 'attachmentsDir' | 'convHub'>,
  workspaceRoot: string,
  candidatePath: string,
  ctx: { sessionId: string; todoId: string | null; threadId: string | null },
  cache: Map<string, { id: string; fileName: string } | null>,
): { id: string; fileName: string } | null {
  const absolute = isAbsolute(candidatePath)
    ? candidatePath
    : resolve(workspaceRoot, candidatePath);
  const cached = cache.get(absolute);
  if (cached !== undefined) return cached;
  try {
    const real = realpathSync(absolute);
    if (!isInsideWorkspace(workspaceRoot, real)) {
      cache.set(absolute, null);
      return null;
    }
    const ext = extname(real).toLowerCase();
    if (!ALLOWED_EXTENSIONS.includes(ext)) {
      cache.set(absolute, null);
      return null;
    }
    const stat = statSync(real);
    if (!stat.isFile() || stat.size <= 0 || stat.size > ATTACHMENT_MAX_BYTES) {
      cache.set(absolute, null);
      return null;
    }
    const bytes = readFileSync(real);
    const fileName = basename(real);
    const reqHash = createHash('sha256').update(real).digest('hex').slice(0, 16);
    const attached = attachOarWorkerFile(deps, {
      sessionId: ctx.sessionId,
      requestId: `needs-owner-${reqHash}`,
      todoId: ctx.todoId,
      threadId: ctx.threadId,
      fileName,
      contentBase64: bytes.toString('base64'),
    });
    const entry = { id: attached.id, fileName };
    cache.set(absolute, entry);
    return entry;
  } catch {
    cache.set(absolute, null);
    return null;
  }
}

export function ingestNeedsOwnerWorkspaceAttachments(
  deps: Pick<MachineDeps, 'db' | 'attachmentsDir' | 'convHub'>,
  input: {
    readonly sessionId: string;
    readonly todoId: string | null;
    readonly threadId: string | null;
    readonly workspaceDir: string | null | undefined;
    readonly text: string;
  },
): { readonly text: string; readonly attachedIds: readonly string[] } {
  if (!input.workspaceDir || input.text.trim() === '') {
    return { text: input.text, attachedIds: [] };
  }
  let workspaceRoot: string;
  try {
    workspaceRoot = realpathSync(input.workspaceDir);
  } catch {
    return { text: input.text, attachedIds: [] };
  }

  const cache = new Map<string, { id: string; fileName: string } | null>();
  const attachedIds: string[] = [];
  const seenIds = new Set<string>();
  const record = (entry: { id: string; fileName: string } | null) => {
    if (entry !== null && !seenIds.has(entry.id)) {
      seenIds.add(entry.id);
      attachedIds.push(entry.id);
    }
    return entry;
  };
  const ingestUri = (uri: string) => {
    try {
      return record(tryIngestPath(deps, workspaceRoot, fileURLToPath(uri), input, cache));
    } catch {
      return null;
    }
  };

  let rewritten = input.text.replace(FILE_URI_MD_RE, (full, label: string, uri: string) => {
    const entry = ingestUri(uri);
    return entry ? `[${label}](attachment:${entry.id})` : full;
  });

  rewritten = rewritten.replace(BARE_FILE_URI_RE, (uri) => {
    const entry = ingestUri(uri);
    return entry ? `[${entry.fileName}](attachment:${entry.id})` : uri;
  });

  rewritten = rewritten.replace(LOCAL_PATH_RE, (full, rawPath: string) => {
    const entry = record(tryIngestPath(deps, workspaceRoot, rawPath, input, cache));
    if (!entry) return full;
    const prefixLen = full.indexOf(rawPath);
    const prefix = prefixLen > 0 ? full.slice(0, prefixLen) : '';
    return `${prefix}[${entry.fileName}](attachment:${entry.id})`;
  });

  return { text: rewritten, attachedIds };
}
