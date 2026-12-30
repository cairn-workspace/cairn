import {
  computeFeedbackFingerprint,
  FEEDBACK_RELAY_CAPABILITIES,
  FEEDBACK_RELAY_VERSION,
  sha256HexText,
} from '../../../../packages/shared/src/protocol/feedback.ts';
import { isSafeAttachmentUrl, type NormalizedFeedbackAttachment } from './format.ts';
import type { DoNamespaceLike, FeedbackEnvLike } from './state.ts';
import { FeedbackState } from './state.ts';

export { FeedbackState };

export interface Env extends FeedbackEnvLike {
  GITHUB_TOKEN?: string | undefined;
  GITHUB_APP_ID?: string | undefined;
  GITHUB_APP_PRIVATE_KEY?: string | undefined;
  GITHUB_APP_INSTALLATION_ID?: string | undefined;
  FEEDBACK_STATE: DoNamespaceLike;
}

const MAX_BODY_BYTES = 48_000;

async function readBoundedUtf8(request: Request, maxBytes: number): Promise<string | null> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (request.body === null) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function str(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed.slice(0, max);
}

const MAX_ATTACHMENTS = 5;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const VALID_MIME_RE = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i;
const VALID_ATTACHMENT_ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;

function normalizeAttachments(raw: unknown): NormalizedFeedbackAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: NormalizedFeedbackAttachment[] = [];
  let totalBytes = 0;
  for (const item of raw.slice(0, MAX_ATTACHMENTS)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const fileName = str(rec.fileName, 200);
    const kind = rec.kind === 'image' || rec.kind === 'video' || rec.kind === 'file' ? rec.kind : null;
    const sizeBytes = typeof rec.sizeBytes === 'number' && Number.isInteger(rec.sizeBytes) ? rec.sizeBytes : 0;
    if (!fileName || !kind || sizeBytes < 1 || sizeBytes > MAX_ATTACHMENT_BYTES) continue;
    if (totalBytes + sizeBytes > MAX_TOTAL_ATTACHMENT_BYTES) continue;
    const rawMime = str(rec.mimeType, 120)?.split(';')[0]?.trim().toLowerCase() ?? '';
    const mimeType = VALID_MIME_RE.test(rawMime) ? rawMime : 'application/octet-stream';
    const attachmentId = str(rec.attachmentId, 80);
    const rawUrl = str(rec.url, 500);
    out.push({
      ...(attachmentId && VALID_ATTACHMENT_ID_RE.test(attachmentId) ? { attachmentId } : {}),
      fileName,
      mimeType,
      sizeBytes,
      kind,
      ...(rawUrl && isSafeAttachmentUrl(rawUrl) ? { url: rawUrl } : {}),
    });
    totalBytes += sizeBytes;
  }
  return out;
}

async function resolveReportId(
  raw: Record<string, unknown>,
  fingerprint: string,
  message: string,
): Promise<string> {
  const explicit = str(raw.reportId, 80);
  if (explicit && /^[A-Za-z0-9_.:-]{6,80}$/.test(explicit)) return explicit;
  const legacyId = str(raw.id, 80);
  if (legacyId && /^[A-Za-z0-9_.:-]{1,80}$/.test(legacyId)) return `legacy-${legacyId}`;
  const digest = await sha256HexText(`${fingerprint}|${message.slice(0, 500)}`);
  return `auto-${digest.slice(0, 24)}`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
      return Response.json({
        ok: true,
        service: 'cairn-feedback-relay',
        version: FEEDBACK_RELAY_VERSION,
        issueAuthor: env.GITHUB_APP_ID?.trim() && env.GITHUB_APP_PRIVATE_KEY?.trim() ? 'github-app' : 'token',
        capabilities: [...FEEDBACK_RELAY_CAPABILITIES],
      });
    }
    if (request.method !== 'POST' || url.pathname !== '/submit') {
      return Response.json({ error: 'Not found' }, { status: 404 });
    }
    const contentType = request.headers.get('content-type') ?? '';
    if (!contentType.toLowerCase().startsWith('application/json')) {
      return Response.json({ error: 'Unsupported media type' }, { status: 415 });
    }
    if (!env.FEEDBACK_STATE) {
      return Response.json({ error: 'Feedback state binding unavailable' }, { status: 503 });
    }

    const rawIp = request.headers.get('cf-connecting-ip') ?? 'unknown';
    const keyHash = (await sha256HexText(rawIp)).slice(0, 16);
    const rateStub = env.FEEDBACK_STATE.get(env.FEEDBACK_STATE.idFromName('rate:global'));
    const rateRes = await rateStub.fetch('https://feedback.internal/rate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ keyHash }),
    });
    const rate = (await rateRes.json().catch(() => ({ ok: false, retryAfterSec: 60 }))) as {
      ok?: boolean;
      retryAfterSec?: number;
    };
    if (!rate.ok) {
      return Response.json(
        { error: 'Too many requests', code: 'rate_limited' },
        {
          status: 429,
          headers: { 'retry-after': String(rate.retryAfterSec ?? 60) },
        },
      );
    }

    const rawText = await readBoundedUtf8(request, MAX_BODY_BYTES);
    if (rawText === null) {
      return Response.json({ error: 'Payload too large' }, { status: 413 });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return Response.json({ error: 'Invalid JSON' }, { status: 400 });
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return Response.json({ error: 'Invalid JSON' }, { status: 400 });
    }
    const body = parsed as Record<string, unknown>;
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (message === '') {
      return Response.json({ error: 'message is required' }, { status: 400 });
    }

    const errorSummary = str(body.errorSummary, 400);
    const rawContext =
      body.context && typeof body.context === 'object' && !Array.isArray(body.context)
        ? (body.context as Record<string, unknown>)
        : {};
    const suppliedFp = str(body.fingerprint, 40);
    const fingerprint =
      suppliedFp && /^fp_[0-9a-f]{16}$/.test(suppliedFp)
        ? suppliedFp
        : await computeFeedbackFingerprint({ message, errorSummary });
    const appVersion = str(rawContext.appVersion, 40);

    const attachments = normalizeAttachments(body.attachments);
    const report = {
      reportId: await resolveReportId(body, fingerprint, message),
      fingerprint,
      createdAt: new Date().toISOString(),
      message: message.slice(0, 4_000),
      route: str(body.route, 200),
      errorSummary,
      context: {
        platform: str(rawContext.platform, 32) ?? 'unknown',
        arch: str(rawContext.arch, 32) ?? 'unknown',
        node: str(rawContext.node, 40) ?? 'unknown',
        ...(appVersion ? { appVersion } : {}),
      },
      logs: str(body.logs, 16_000),
      ...(attachments.length > 0 ? { attachments } : {}),
    };

    const reportStub = env.FEEDBACK_STATE.get(
      env.FEEDBACK_STATE.idFromName(`report:${report.reportId}`),
    );
    const res = await reportStub.fetch('https://feedback.internal/report', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(report),
    });
    const text = await res.text();
    return new Response(text, {
      status: res.status,
      headers: {
        'content-type': res.headers.get('content-type') ?? 'application/json',
      },
    });
  },
};
