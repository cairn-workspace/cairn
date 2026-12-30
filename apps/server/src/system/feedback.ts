import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  FEEDBACK_ENDPOINT,
  FEEDBACK_MAX_ATTACHMENT_BYTES,
  FEEDBACK_MAX_ATTACHMENTS,
  FEEDBACK_MAX_TOTAL_ATTACHMENT_BYTES,
  type FeedbackAttachment,
  type FeedbackStatusResponse,
  type FeedbackSubmitBody,
  type FeedbackSubmitResponse,
  feedbackStatusResponseSchema,
  HTTP_PROBE_TIMEOUT_MS,
  redactSecrets,
} from '@cairn/shared';
import { computeFeedbackFingerprint } from '@cairn/shared/feedback';
import { and, asc, eq, inArray, isNull, lte, or, type SQL } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { attachment as attachmentTable } from '../db/schema/core.js';
import {
  feedbackReport,
  type StoredFeedbackAttachment,
  type StoredFeedbackPayload,
} from '../db/schema/feedback.js';

const MAX_DIAGNOSTICS_CHARS = 12_000;
const MAX_CLIENT_LOGS_CHARS = 16_000;
const PER_FILE_TAIL_CHARS = 4_000;
const MAX_LOG_FILES = 6;
const MAX_DIR_ENTRIES = 300;
const MAX_OUTBOX_ATTEMPTS = 40;
const CLAIM_LEASE_BUFFER_MS = 5_000;
const DEFAULT_SYNC_TIMEOUT_MS = 8_000;
const RETENTION_SENT_MS = 30 * 24 * 60 * 60 * 1000;
const RETENTION_REJECTED_MS = 7 * 24 * 60 * 60 * 1000;
const BACKOFF_STEPS_MS = [15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000] as const;
const VALID_REPORT_ID_RE = /^[A-Za-z0-9_.:-]{6,80}$/;

export const DEFAULT_FEEDBACK_ENDPOINT = FEEDBACK_ENDPOINT;

type FeedbackRow = typeof feedbackReport.$inferSelect;

export type FeedbackErrorCode = 'payload_too_large' | 'delivery_failed' | 'rejected';

export interface SubmitFeedbackResult {
  httpStatus: 201 | 422;
  body:
    | FeedbackSubmitResponse
    | { error: string; code: FeedbackErrorCode; reportId: string; status: 'rejected' };
}

function classifyFeedbackError(lastError: string | null): FeedbackErrorCode {
  const text = lastError ?? '';
  if (/http 413|payload too large/i.test(text)) return 'payload_too_large';
  if (text.startsWith('delivery retries exhausted')) return 'delivery_failed';
  return 'rejected';
}

function warnFeedbackError(context: string, err: unknown, ignoreMissing = false): void {
  const code =
    err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
  if (ignoreMissing && (code === 'ENOENT' || code === 'ENOTDIR')) return;
  const detail = err instanceof Error ? err.message : String(err);
  console.warn(`[feedback] ${context}: ${detail}`);
}

function isHttpsUrl(raw: string): boolean {
  try {
    return new URL(raw).protocol === 'https:';
  } catch {
    return false;
  }
}

export function sanitizeFeedbackText(raw: string, extraSecrets: readonly string[] = []): string {
  let out = String(redactSecrets(raw).value);
  for (const secret of extraSecrets) {
    if (secret.length >= 6) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out
    .replace(/\bcairn_dev_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~-]{10,}/gi, 'Bearer [REDACTED]')
    .replace(/\bcairn_session=[^;\s"'`]+/g, 'cairn_session=[REDACTED]')
    .replace(
      /\b((?:access[_-]?)?token|api[_-]?key|apikey|access[_-]?key|client[_-]?secret|secret[_-]?key|password|passwd)\b(\s*[:=]\s*)["']?[^\s"',;&]+["']?/gi,
      '$1$2[REDACTED]',
    )
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic [REDACTED]')
    .replace(/([#?&](?:pair|token)=)[^\s&#"'`]+/gi, '$1[REDACTED]')
    .replace(/((?:set-)?cookie:\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/\/Users\/[^/\s"'`]+/g, '/Users/~')
    .replace(/\/home\/[^/\s"'`]+/g, '/home/~')
    .replace(/[A-Z]:\\Users\\[^\\\s"'`]+/gi, 'C:\\Users\\~');
}

function readTail(path: string, maxChars: number): string {
  try {
    const content = readFileSync(path, 'utf8');
    return content.length <= maxChars ? content : content.slice(-maxChars);
  } catch {
    return '';
  }
}

function pushLogDirCandidates(
  dir: string,
  candidates: Array<{ path: string; name: string; mtimeMs: number }>,
): void {
  if (!existsSync(dir)) return;
  let entries: string[];
  try {
    entries = readdirSync(dir).slice(0, MAX_DIR_ENTRIES);
  } catch (err) {
    warnFeedbackError(`scan diagnostics log dir (${dir}) failed`, err, true);
    return;
  }
  for (const entry of entries) {
    if (!entry.endsWith('.log')) continue;
    const full = join(dir, entry);
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile() || st.size === 0) continue;
      candidates.push({ path: full, name: entry, mtimeMs: st.mtimeMs });
    } catch (err) {
      warnFeedbackError(`stat log candidate failed`, err, true);
    }
  }
}

export function collectSanitizedDiagnostics(input: {
  homeDir: string;
  dataDir: string;
  localAppDataDir?: string | null;
  maxChars?: number;
  extraSecrets?: readonly string[];
}): string {
  const maxChars = input.maxChars ?? MAX_DIAGNOSTICS_CHARS;
  const localAppDataDir =
    input.localAppDataDir === undefined
      ? (process.env.LOCALAPPDATA ?? null)
      : input.localAppDataDir;
  const dirs = [
    ...new Set([
      join(input.homeDir, 'logs'),
      join(input.dataDir, 'logs'),
      input.homeDir,
      ...(localAppDataDir
        ? [
            join(localAppDataDir, 'doubao_cli', 'logs', 'native'),
            join(localAppDataDir, 'doubao_cli', 'logs'),
          ]
        : []),
    ]),
  ];
  const candidates: Array<{ path: string; name: string; mtimeMs: number }> = [];
  for (const dir of dirs) pushLogDirCandidates(dir, candidates);
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
  const chunks: string[] = [];
  let total = 0;
  for (const file of candidates.slice(0, MAX_LOG_FILES)) {
    const tail = sanitizeFeedbackText(
      readTail(file.path, PER_FILE_TAIL_CHARS),
      input.extraSecrets,
    ).trim();
    if (tail === '') continue;
    const block = `--- ${file.name} ---\n${tail}`;
    if (total + block.length > maxChars) {
      const remaining = maxChars - total;
      if (remaining > 200) chunks.push(block.slice(0, remaining));
      break;
    }
    chunks.push(block);
    total += block.length;
  }
  return chunks.join('\n\n');
}

function backoffMs(attempt: number, reportId: string): number {
  const base =
    BACKOFF_STEPS_MS[Math.min(Math.max(attempt - 1, 0), BACKOFF_STEPS_MS.length - 1)] ?? 900_000;
  let jitterSeed = 0;
  for (let i = 0; i < reportId.length; i++)
    jitterSeed = (jitterSeed * 31 + reportId.charCodeAt(i)) >>> 0;
  return base + (jitterSeed % 1_000);
}

function shortErrorDetail(err: unknown): string {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return sanitizeFeedbackText(msg).slice(0, 180) || 'network error';
}

function issueNumberFromResponse(raw: {
  id: string;
  issueUrl?: string | null;
  issueNumber?: unknown;
}): number | null {
  if (
    typeof raw.issueNumber === 'number' &&
    Number.isInteger(raw.issueNumber) &&
    raw.issueNumber > 0
  ) {
    return raw.issueNumber;
  }
  const fromId = /#(\d+)/.exec(raw.id)?.[1];
  if (fromId) return Number(fromId);
  if (typeof raw.issueUrl === 'string') {
    const fromUrl = /\/issues\/(\d+)/.exec(raw.issueUrl)?.[1];
    if (fromUrl) return Number(fromUrl);
  }
  return null;
}

function statusResponseOf(row: FeedbackRow): FeedbackStatusResponse {
  return feedbackStatusResponseSchema.parse({
    reportId: row.id,
    status: row.status,
    issueUrl: row.issueUrl,
    issueNumber: row.issueNumber,
    attempts: row.attempts,
    nextAttemptAt: row.status === 'queued' ? row.nextAttemptAt : null,
    lastError: row.lastError,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

function rowById(db: Db, reportId: string): FeedbackRow | undefined {
  return db.select().from(feedbackReport).where(eq(feedbackReport.id, reportId)).get();
}

async function deliverFeedbackRow(input: {
  db: Db;
  row: FeedbackRow;
  endpoint: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: number;
  force?: boolean;
}): Promise<FeedbackRow> {
  const { db, row, endpoint } = input;
  const now = input.now ?? Date.now();
  const timeoutMs = input.timeoutMs ?? HTTP_PROBE_TIMEOUT_MS;
  const conditions: SQL[] = [
    eq(feedbackReport.id, row.id),
    input.force
      ? inArray(feedbackReport.status, ['queued', 'rejected'])
      : eq(feedbackReport.status, 'queued'),
    or(isNull(feedbackReport.leaseUntil), lte(feedbackReport.leaseUntil, now)) as SQL,
  ];
  if (!input.force) {
    conditions.push(lte(feedbackReport.nextAttemptAt, now));
  }
  const claim = db
    .update(feedbackReport)
    .set({ leaseUntil: now + timeoutMs + CLAIM_LEASE_BUFFER_MS, updatedAt: now })
    .where(and(...conditions))
    .run();
  if (claim.changes !== 1) return rowById(db, row.id) ?? row;

  const attemptNo = row.attempts + 1;
  const finishBase = () => ({
    attempts: attemptNo,
    leaseUntil: null,
    updatedAt: input.now ?? Date.now(),
  });

  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  let nextRow: Omit<FeedbackRow, 'id' | 'teamId' | 'fingerprint' | 'payload' | 'createdAt'>;
  try {
    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(row.payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) {
      const remote = (await res.json().catch(() => null)) as {
        id?: unknown;
        issueUrl?: unknown;
        issueNumber?: unknown;
      } | null;
      if (remote && typeof remote.id === 'string' && remote.id !== '') {
        const safeUrl =
          typeof remote.issueUrl === 'string' && isHttpsUrl(remote.issueUrl)
            ? remote.issueUrl
            : null;
        const issueNumber = issueNumberFromResponse({
          id: remote.id,
          issueUrl: safeUrl,
          ...(typeof remote.issueNumber === 'number' ? { issueNumber: remote.issueNumber } : {}),
        });
        nextRow = {
          status: 'sent',
          issueUrl: safeUrl,
          issueNumber,
          nextAttemptAt: null,
          lastError: null,
          sentAt: input.now ?? Date.now(),
          ...finishBase(),
        };
      } else {
        nextRow = queuedRetry(row, attemptNo, 'invalid relay response', finishBase());
      }
    } else if (res.status === 429 || res.status >= 500) {
      const retryAfter = Number(res.headers.get('retry-after'));
      const failed = queuedRetry(row, attemptNo, `relay HTTP ${res.status}`, finishBase());
      if (Number.isFinite(retryAfter) && retryAfter > 0) {
        failed.nextAttemptAt = finishBase().updatedAt + Math.min(retryAfter * 1000, 3_600_000);
      }
      nextRow = failed;
    } else {
      nextRow = {
        ...finishBase(),
        status: 'rejected',
        issueUrl: null,
        issueNumber: null,
        nextAttemptAt: null,
        sentAt: null,
        lastError: `relay rejected report (HTTP ${res.status})`,
      };
    }
  } catch (err) {
    nextRow = queuedRetry(row, attemptNo, shortErrorDetail(err), finishBase());
  }

  db.update(feedbackReport).set(nextRow).where(eq(feedbackReport.id, row.id)).run();
  return rowById(db, row.id) ?? { ...row, ...nextRow };
}

function queuedRetry(
  row: FeedbackRow,
  attemptNo: number,
  reason: string,
  finishBase: { attempts: number; leaseUntil: null; updatedAt: number },
): Omit<FeedbackRow, 'id' | 'teamId' | 'fingerprint' | 'payload' | 'createdAt'> {
  if (attemptNo >= MAX_OUTBOX_ATTEMPTS) {
    return {
      ...finishBase,
      status: 'rejected',
      issueUrl: row.issueUrl,
      issueNumber: row.issueNumber,
      nextAttemptAt: null,
      sentAt: null,
      lastError: `delivery retries exhausted (${reason})`,
    };
  }
  return {
    ...finishBase,
    status: 'queued',
    issueUrl: row.issueUrl,
    issueNumber: row.issueNumber,
    nextAttemptAt: finishBase.updatedAt + backoffMs(attemptNo, row.id),
    sentAt: null,
    lastError: reason,
  };
}

function submitResultFromRow(row: FeedbackRow): SubmitFeedbackResult {
  if (row.status === 'rejected') {
    return {
      httpStatus: 422,
      body: {
        error: row.lastError ?? 'Feedback report rejected',
        code: classifyFeedbackError(row.lastError),
        reportId: row.id,
        status: 'rejected',
      },
    };
  }
  return {
    httpStatus: 201,
    body: {
      ok: true,
      id: row.id,
      reportId: row.id,
      status: row.status,
      issueUrl: row.issueUrl,
      issueNumber: row.issueNumber,
    },
  };
}

function buildClientFeedbackLogs(
  clientContext: NonNullable<FeedbackSubmitBody['clientContext']>,
  clientLogs: string | undefined,
  extraSecrets: readonly string[],
): string {
  const envParts: string[] = [];
  if (clientContext.osVersion) {
    envParts.push(`os=${sanitizeFeedbackText(clientContext.osVersion, extraSecrets)}`);
  }
  if (clientContext.channel) {
    envParts.push(`channel=${sanitizeFeedbackText(clientContext.channel, extraSecrets)}`);
  }
  const envHeader = envParts.length > 0 ? `Client environment: ${envParts.join(', ')}` : '';
  const sanitizedLogs =
    clientLogs !== undefined ? sanitizeFeedbackText(clientLogs, extraSecrets).trim() : '';
  if (envHeader !== '' && sanitizedLogs !== '') {
    return `${envHeader}\n\n${sanitizedLogs}`.slice(0, MAX_CLIENT_LOGS_CHARS);
  }
  return (envHeader || sanitizedLogs).slice(0, MAX_CLIENT_LOGS_CHARS);
}

function resolveEndpoint(explicit?: string | null): string | null {
  if (explicit !== undefined) return explicit && explicit.trim() !== '' ? explicit : null;
  const fromEnv = process.env.CAIRN_FEEDBACK_ENDPOINT;
  if (fromEnv !== undefined) return fromEnv.trim() !== '' ? fromEnv : null;
  return DEFAULT_FEEDBACK_ENDPOINT;
}

const VALID_ATTACHMENT_MIME_RE = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i;
const VALID_ATTACHMENT_ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;

function sanitizeFeedbackAttachmentFileName(raw: string, extraSecrets: readonly string[]): string {
  const redacted = sanitizeFeedbackText(raw, extraSecrets);
  const base = redacted.split(/[\\/]/).filter(Boolean).at(-1) ?? redacted;
  let stripped = '';
  for (let i = 0; i < base.length; i += 1) {
    const code = base.charCodeAt(i);
    stripped += code < 0x20 || code === 0x7f || code === 0x60 ? ' ' : base[i];
  }
  const cleaned = stripped.replace(/\s+/g, ' ').trim().slice(0, 200);
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? 'attachment' : cleaned;
}

function sanitizeFeedbackAttachments(
  attachments: readonly FeedbackAttachment[] | undefined,
  extraSecrets: readonly string[],
  db: Db,
  teamId: string,
): StoredFeedbackAttachment[] {
  if (!attachments || attachments.length === 0) return [];
  const out: StoredFeedbackAttachment[] = [];
  let totalBytes = 0;
  for (const att of attachments.slice(0, FEEDBACK_MAX_ATTACHMENTS)) {
    if (
      !Number.isInteger(att.sizeBytes) ||
      att.sizeBytes < 1 ||
      att.sizeBytes > FEEDBACK_MAX_ATTACHMENT_BYTES
    ) {
      continue;
    }
    if (totalBytes + att.sizeBytes > FEEDBACK_MAX_TOTAL_ATTACHMENT_BYTES) continue;
    let safeAttachmentId: string | undefined;
    if (typeof att.attachmentId === 'string' && VALID_ATTACHMENT_ID_RE.test(att.attachmentId)) {
      const existingAtt = db
        .select({ teamId: attachmentTable.teamId })
        .from(attachmentTable)
        .where(eq(attachmentTable.id, att.attachmentId))
        .get();
      if (existingAtt && existingAtt.teamId !== teamId) continue;
      safeAttachmentId = att.attachmentId;
    }
    const rawMime = att.mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
    const mimeType = VALID_ATTACHMENT_MIME_RE.test(rawMime) ? rawMime : 'application/octet-stream';
    const safeUrl =
      typeof att.url === 'string' && isHttpsUrl(att.url) && !/[\s()<>]/.test(att.url)
        ? att.url.slice(0, 500)
        : undefined;
    out.push({
      ...(safeAttachmentId !== undefined ? { attachmentId: safeAttachmentId } : {}),
      fileName: sanitizeFeedbackAttachmentFileName(att.fileName, extraSecrets),
      mimeType,
      sizeBytes: att.sizeBytes,
      kind: att.kind,
      ...(safeUrl !== undefined ? { url: safeUrl } : {}),
    });
    totalBytes += att.sizeBytes;
  }
  return out;
}

export async function submitFeedbackReport(input: {
  db: Db;
  teamId: string;
  body: FeedbackSubmitBody;
  homeDir: string;
  dataDir: string;
  localAppDataDir?: string | null;
  endpoint?: string | null;
  fetchImpl?: typeof fetch;
  extraSecrets?: readonly string[];
  now?: number;
  syncTimeoutMs?: number;
}): Promise<SubmitFeedbackResult> {
  const now = input.now ?? Date.now();
  const includeLogs = input.body.includeLogs !== false;
  const extraSecrets = input.extraSecrets ?? [];
  const message = sanitizeFeedbackText(input.body.message, extraSecrets);
  const route =
    input.body.route !== undefined ? sanitizeFeedbackText(input.body.route, extraSecrets) : null;
  const errorSummary =
    input.body.errorSummary !== undefined
      ? sanitizeFeedbackText(input.body.errorSummary, extraSecrets)
      : null;
  const clientContext = input.body.clientContext;
  const logs = !includeLogs
    ? ''
    : clientContext !== undefined
      ? buildClientFeedbackLogs(clientContext, input.body.clientLogs, extraSecrets)
      : input.body.clientLogs !== undefined
        ? sanitizeFeedbackText(input.body.clientLogs, extraSecrets)
            .trim()
            .slice(0, MAX_CLIENT_LOGS_CHARS)
        : collectSanitizedDiagnostics({
            homeDir: input.homeDir,
            dataDir: input.dataDir,
            localAppDataDir: input.localAppDataDir ?? null,
            ...(input.extraSecrets !== undefined ? { extraSecrets: input.extraSecrets } : {}),
          });
  const fingerprint = await computeFeedbackFingerprint({ message, errorSummary });

  const candidateId =
    typeof input.body.reportId === 'string' && VALID_REPORT_ID_RE.test(input.body.reportId)
      ? input.body.reportId
      : null;
  let reportId = candidateId ?? `fb_${randomBytes(12).toString('hex')}`;

  const existing = rowById(input.db, reportId);
  if (existing && existing.teamId === input.teamId) {
    if (existing.status === 'queued' || existing.status === 'rejected') {
      // Explicit user retry re-delivers both queued and rejected rows; the background worker only scans queued.
      const endpoint = resolveEndpoint(input.endpoint);
      if (endpoint) {
        const after = await deliverFeedbackRow({
          db: input.db,
          row: existing,
          endpoint,
          ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
          ...(input.syncTimeoutMs !== undefined ? { timeoutMs: input.syncTimeoutMs } : {}),
          now,
          force: true,
        });
        return submitResultFromRow(after);
      }
    }
    return submitResultFromRow(existing);
  }
  if (existing && existing.teamId !== input.teamId) {
    reportId = `fb_${randomBytes(12).toString('hex')}`;
  }

  const attachments = sanitizeFeedbackAttachments(
    input.body.attachments,
    extraSecrets,
    input.db,
    input.teamId,
  );
  const payload: StoredFeedbackPayload = {
    reportId,
    fingerprint,
    createdAt: new Date(now).toISOString(),
    message,
    route,
    errorSummary,
    context: clientContext
      ? {
          platform: clientContext.platform,
          arch: clientContext.arch,
          node: process.version,
          ...(clientContext.appVersion
            ? { appVersion: sanitizeFeedbackText(clientContext.appVersion, extraSecrets) }
            : {}),
        }
      : {
          platform: process.platform,
          arch: process.arch,
          node: process.version,
        },
    ...(logs !== '' ? { logs } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
  };

  input.db
    .insert(feedbackReport)
    .values({
      id: reportId,
      teamId: input.teamId,
      fingerprint,
      status: 'queued',
      payload,
      issueUrl: null,
      issueNumber: null,
      attempts: 0,
      nextAttemptAt: now,
      leaseUntil: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
      sentAt: null,
    })
    .onConflictDoNothing()
    .run();

  const stored = rowById(input.db, reportId);
  if (!stored) throw new Error('Failed to persist feedback report in outbox');
  const endpoint = resolveEndpoint(input.endpoint);
  if (!endpoint) return submitResultFromRow(stored);

  const delivered = await deliverFeedbackRow({
    db: input.db,
    row: stored,
    endpoint,
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
    timeoutMs: input.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS,
    now,
  });
  return submitResultFromRow(delivered);
}

export function getFeedbackStatus(input: {
  db: Db;
  teamId: string;
  reportId: string;
}): FeedbackStatusResponse | null {
  const row = rowById(input.db, input.reportId);
  if (!row || row.teamId !== input.teamId) return null;
  return statusResponseOf(row);
}

export async function runFeedbackOutboxTick(input: {
  db: Db;
  endpoint?: string | null;
  fetchImpl?: typeof fetch;
  now?: number;
  batchSize?: number;
}): Promise<{ attempted: number; sent: number; queued: number; rejected: number }> {
  const now = input.now ?? Date.now();
  const endpoint = resolveEndpoint(input.endpoint);
  if (!endpoint) return { attempted: 0, sent: 0, queued: 0, rejected: 0 };

  const batchSize = input.batchSize ?? 10;
  const rows = input.db
    .select()
    .from(feedbackReport)
    .where(
      and(
        eq(feedbackReport.status, 'queued'),
        lte(feedbackReport.nextAttemptAt, now),
        or(isNull(feedbackReport.leaseUntil), lte(feedbackReport.leaseUntil, now)),
      ),
    )
    .orderBy(asc(feedbackReport.nextAttemptAt), asc(feedbackReport.createdAt))
    .limit(batchSize)
    .all();

  const result = { attempted: 0, sent: 0, queued: 0, rejected: 0 };
  for (const row of rows) {
    const after = await deliverFeedbackRow({
      db: input.db,
      row,
      endpoint,
      ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
      timeoutMs: HTTP_PROBE_TIMEOUT_MS,
      now,
    });
    result.attempted += 1;
    if (after.status === 'sent') result.sent += 1;
    else if (after.status === 'rejected') result.rejected += 1;
    else result.queued += 1;
  }

  input.db
    .delete(feedbackReport)
    .where(
      and(eq(feedbackReport.status, 'sent'), lte(feedbackReport.sentAt, now - RETENTION_SENT_MS)),
    )
    .run();
  input.db
    .delete(feedbackReport)
    .where(
      and(
        eq(feedbackReport.status, 'rejected'),
        lte(feedbackReport.updatedAt, now - RETENTION_REJECTED_MS),
      ),
    )
    .run();

  return result;
}

export function startFeedbackOutboxWorker(input: {
  db: Db;
  fetchImpl?: typeof fetch;
  intervalMs?: number;
}): NodeJS.Timeout {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runFeedbackOutboxTick({
        db: input.db,
        ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
      });
    } catch (err) {
      warnFeedbackError('background outbox tick failed', err);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => {
    void tick();
  }, input.intervalMs ?? 5_000);
  timer.unref();
  return timer;
}
