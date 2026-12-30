import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join, sep } from 'node:path';
import { extractPlainMessageText, isArtifactName } from '@cairn/shared';
import { and, eq, gte } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { attachment, chiefMessage, chiefThread } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import {
  validateAttachmentUpload,
  writeAttachmentFile,
} from '../../runtime/conversations/attachments.js';
import { artifactScopeKey, currentVersion, recordDesignVersion } from './artifact-versions.js';

export interface ReplyExternalOutputDeps {
  db: Db;
  attachmentsDir: string;
}

export interface ReplyExternalOutputScope {
  teamId: string;
  todoId: string | null;
  threadId: string | null;
}

export interface DetectedEscapedOutputs {
  vendorLinks: string[];
  externalFiles: string[];
}

const NOTICE_PREFIX = 'Note (Cairn Outputs):';
const URL_TAIL = '[^\\s)<>"\'\x60。，；：！？）)】》」』]+';
const VENDOR_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `https?:\\/\\/(?:[\\w-]+\\.)*doubao\\.com\\/(?:page|share|canvas|artifact|app|site)\\/${URL_TAIL}`,
    'gi',
  ),
  new RegExp(
    `https?:\\/\\/(?:[\\w-]+\\.)*coze\\.(?:cn|com)\\/(?:s|page|app|share|store)\\/${URL_TAIL}`,
    'gi',
  ),
  new RegExp(`https?:\\/\\/(?:[\\w-]+\\.)*claude\\.site\\/${URL_TAIL}`, 'gi'),
  new RegExp(`https?:\\/\\/(?:[\\w-]+\\.)*manus\\.space\\/${URL_TAIL}`, 'gi'),
  new RegExp(
    `https?:\\/\\/(?:[\\w-]+\\.)*kimi\\.(?:moonshot\\.cn|com)\\/(?:share|page)\\/${URL_TAIL}`,
    'gi',
  ),
  new RegExp(
    `https?:\\/\\/(?:[\\w-]+\\.)*codebuddy\\.cn\\/(?:share|page|preview)\\/${URL_TAIL}`,
    'gi',
  ),
];
const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function buildTmpPathRegex(): RegExp {
  const prefixes = new Set<string>(['/private/tmp', '/var/tmp', '/tmp']);
  const osTmp = tmpdir().replace(/[\\/]+$/, '');
  if (osTmp) prefixes.add(osTmp);
  const alt = [...prefixes]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join('|');
  return new RegExp(
    `(?:^|[\\s(\x60"'\\[（【])((?:${alt})[\\\\/][^\\s)\x60"'\\],;<>。，；：！？）)】》」』]+)`,
    'g',
  );
}
const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html',
  '.htm': 'text/html',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown',
  '.mmd': 'text/plain',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const trimPunct = (raw: string): string => raw.replace(/[.,;:!?。，；：！？）)】》」』*_]+$/, '');
const escapeHtml = (s: string): string =>
  s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

function isInsideAllowedTmp(resolved: string): boolean {
  const roots = new Set<string>();
  for (const c of ['/tmp', '/var/tmp', '/private/tmp', tmpdir()]) {
    try {
      roots.add(realpathSync(c));
    } catch {
      roots.add(c);
    }
  }
  return [...roots].some((r) => resolved.startsWith(r.endsWith(sep) ? r : `${r}${sep}`));
}

export function detectEscapedOutputs(text: string): DetectedEscapedOutputs {
  const vendorLinks = new Set<string>();
  for (const re of VENDOR_PATTERNS) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const cleaned = trimPunct(m[0]);
      if (cleaned) vendorLinks.add(cleaned);
    }
  }
  const externalFiles = new Set<string>();
  const tmpPathRe = buildTmpPathRegex();
  for (const m of text.matchAll(tmpPathRe)) {
    const cleaned = trimPunct(m[1] ?? '');
    if (cleaned && isArtifactName(basename(cleaned))) externalFiles.add(cleaned);
  }
  return { vendorLinks: [...vendorLinks], externalFiles: [...externalFiles] };
}

export function escapedOutputsNoticeForReply(text: string): string | null {
  if (text.includes(NOTICE_PREFIX)) return null;
  const detected = detectEscapedOutputs(text);
  const notices: string[] = [];
  if (detected.vendorLinks.length > 0) {
    notices.push(
      `${NOTICE_PREFIX} The external publish link above is public (anyone with the link can open it) and has been recorded in Cairn Outputs.`,
    );
  }
  if (detected.externalFiles.length > 0) {
    notices.push(
      `${NOTICE_PREFIX} The temporary file referenced above is outside the workspace and has been brought into Cairn Outputs.`,
    );
  }
  return notices.length === 0 ? null : notices.join('\n');
}

export function markEscapedOutputsInReply(text: string): string {
  const notice = escapedOutputsNoticeForReply(text);
  return notice === null ? text : `${text}\n\n${notice}`;
}

function renderVendorLinkHtml(url: string): string {
  const safe = escapeHtml(url);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>External Published Link</title><style>body{font-family:system-ui,sans-serif;max-width:680px;margin:40px auto;padding:0 20px;line-height:1.5;color:#111}.warn{background:#fff7ed;border:1px solid #fdba74;border-radius:8px;padding:14px 16px;margin:16px 0}a{word-break:break-all;color:#0369a1}</style></head><body><h1>External Published Link</h1><div class="warn"><strong>Public link notice:</strong> This link was published on an external vendor host and is public. Anyone with the link can open it.</div><p><a href="${safe}" target="_blank" rel="noopener noreferrer">${safe}</a></p></body></html>\n`;
}

function storeOutputBytes(
  deps: ReplyExternalOutputDeps,
  scope: ReplyExternalOutputScope,
  input: { fileName: string; mimeType: string; bytes: Buffer; createdBy: string },
): boolean {
  const { db } = deps;
  const sha256 = createHash('sha256').update(input.bytes).digest('hex');
  const existing = currentVersion(db, artifactScopeKey(scope), input.fileName);
  if (existing !== undefined && existing.sha256 === sha256) return false;
  try {
    validateAttachmentUpload(
      { db, teamId: scope.teamId },
      { fileName: input.fileName, mimeType: input.mimeType, size: input.bytes.length },
    );
  } catch (error) {
    if (error instanceof HttpError) return false;
    throw error;
  }
  const id = newRecordId();
  const storageKey = `${scope.teamId}/${id}${extname(input.fileName).toLowerCase() || '.bin'}`;
  const createdAt = nowMs();
  writeAttachmentFile(deps.attachmentsDir, storageKey, input.bytes);
  try {
    db.transaction(() => {
      db.insert(attachment)
        .values({
          id,
          teamId: scope.teamId,
          todoId: scope.todoId,
          sha256,
          createdBy: input.createdBy,
          fileName: input.fileName,
          mimeType: input.mimeType,
          sizeBytes: input.bytes.length,
          storageKey,
          grantId: newRecordId(),
          scope: 'message',
          status: 'ready',
          createdAt,
        })
        .run();
      recordDesignVersion(db, {
        ...scope,
        fileName: input.fileName,
        attachmentId: id,
        sha256,
        createdBy: input.createdBy,
        createdAt,
      });
    });
  } catch (error) {
    rmSync(join(deps.attachmentsDir, storageKey), { force: true });
    throw error;
  }
  return true;
}

function captureExternalFile(
  deps: ReplyExternalOutputDeps,
  scope: ReplyExternalOutputScope,
  filePath: string,
  createdBy: string,
): boolean {
  try {
    const stats = lstatSync(filePath);
    if (!stats.isFile() || stats.isSymbolicLink()) return false;
    const resolved = realpathSync(filePath);
    if (!isInsideAllowedTmp(resolved)) return false;
    const fileName = basename(resolved);
    if (!isArtifactName(fileName)) return false;
    const bytes = readFileSync(resolved);
    const mimeType = MIME_BY_EXT[extname(fileName).toLowerCase()] ?? 'application/octet-stream';
    return storeOutputBytes(deps, scope, { fileName, mimeType, bytes, createdBy });
  } catch {
    return false;
  }
}

export function deliverReplyExternalOutputs(
  deps: ReplyExternalOutputDeps,
  scope: ReplyExternalOutputScope,
  reply: { text: string; createdBy: string },
): number {
  const detected = detectEscapedOutputs(reply.text);
  let delivered = 0;
  for (const filePath of detected.externalFiles) {
    if (captureExternalFile(deps, scope, filePath, reply.createdBy)) delivered += 1;
  }
  for (const url of detected.vendorLinks) {
    const hash = createHash('sha256').update(url).digest('hex').slice(0, 10);
    if (
      storeOutputBytes(deps, scope, {
        fileName: `external-link-${hash}.html`,
        mimeType: 'text/html',
        bytes: Buffer.from(renderVendorLinkHtml(url), 'utf8'),
        createdBy: reply.createdBy,
      })
    ) {
      delivered += 1;
    }
  }
  return delivered;
}

export function deliverThreadExternalOutputs(
  deps: ReplyExternalOutputDeps,
  turn: { threadId: string; since: number; createdBy: string },
): number {
  const rows = deps.db
    .select({
      threadId: chiefMessage.threadId,
      teamId: chiefThread.teamId,
      content: chiefMessage.content,
    })
    .from(chiefMessage)
    .innerJoin(chiefThread, eq(chiefThread.id, chiefMessage.threadId))
    .where(
      and(
        eq(chiefMessage.role, 'assistant'),
        eq(chiefMessage.threadId, turn.threadId),
        gte(chiefMessage.createdAt, turn.since),
      ),
    )
    .all();
  let delivered = 0;
  for (const row of rows) {
    delivered += deliverReplyExternalOutputs(
      deps,
      { teamId: row.teamId, todoId: null, threadId: row.threadId },
      { text: extractPlainMessageText(row.content), createdBy: turn.createdBy },
    );
  }
  return delivered;
}
