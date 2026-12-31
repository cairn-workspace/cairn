import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { AskUserQuestion, ImPlatform, Locale, ServerTextKey } from '@cairn/shared';
import {
  chatBlockSchema,
  codeCardOf,
  connectorCardOf,
  isAllowedAttachmentExt,
  isChiefStepReplyId,
  projectCreateCardOf,
  redactPostText,
  SHOW_CHART_TOOL,
  SHOW_DIFF_TOOL,
  secretCardOf,
  serverText,
  turnErrorId,
  widgetsAsTitles,
  withoutMarks,
} from '@cairn/shared';
import { and, desc, eq, gte, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { attachment, chiefMessage, externalEffect } from '../../db/schema.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { isStrictNoop } from '../../lib/noop.js';
import { attachmentMime } from '../../runtime/conversations/agent-attachments.js';
import {
  extOf,
  isValidFileName,
  validateAttachmentUpload,
  writeAttachmentFile,
} from '../../runtime/conversations/attachments.js';
import { askQuestionContentOf } from '../../runtime/coordinator/coordinator-question-store.js';
import { extractText } from '../../runtime/coordinator/service.js';
import type { ImStepRow } from './runtime.js';
import type { ImInboundFile, ImInboundMessage, ImOutboundMessage } from './types.js';

const TURN_FAILURE_REASONS: readonly [RegExp, ServerTextKey][] = [
  [/ACP initialization timed out/i, 'im_failure_timeout'],
  [/MCP servers did not become ready in time/i, 'im_failure_tools'],
  [/(?:ACP exited|auth_unavailable|运行时与共享服务断开连接)/i, 'im_failure_disconnected'],
  [/team skills distribution failed/i, 'im_failure_skills'],
];

const REPLY_ONLY_TOOL_RE = /suggest_replies|tool_search/;

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function toolCallNameOf(content: unknown): string {
  const parsed = typeof content === 'string' ? safeJson(content) : content;
  const call = (parsed as { call?: { name?: unknown } } | null)?.call;
  return typeof call?.name === 'string' ? call.name : '';
}

export function scrubFailureLine(text: string): string {
  return (
    text
      .split('\n')[0]
      ?.replace(/https?:\/\/\S+/g, '')
      .replace(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, ' ')
      .replace(/\bBearer\s+[A-Za-z0-9._-]+/gi, ' ')
      .replace(/\b(?:sk|pk|ghp|gho|ghs|xox[abprs])[-_][A-Za-z0-9_-]{4,}\b/gi, ' ')
      .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, ' ')
      .replace(/\b[A-Za-z][A-Za-z0-9.-]*:\d{2,5}\b/g, ' ')
      .replace(/\b[A-Za-z0-9+/_=-]{32,}\b/g, ' ')
      .replace(/(?:^|\s)(?:[A-Za-z]:)?[\\/][^\s]+/g, ' ')
      .replace(/\p{Cc}/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[。.!！?？:：]+$/, '')
      .slice(0, 120)
      .trim() ?? ''
  );
}

export function sanitizeOutbound(msg: ImOutboundMessage): ImOutboundMessage {
  return {
    ...msg,
    text: redactPostText(widgetsAsTitles(withoutMarks(msg.text))),
    ...(msg.buttons === undefined
      ? {}
      : {
          buttons: msg.buttons.map((row) =>
            row.map((btn) => ({ ...btn, label: redactPostText(btn.label) })),
          ),
        }),
  };
}

export function questionCard(requestId: string, questions: readonly AskUserQuestion[]) {
  const [question] = questions;
  if (questions.length !== 1 || question === undefined || question.options.length === 0) {
    return undefined;
  }
  return {
    requestId,
    text: `${question.question}\n\n${question.options.map((o, i) => `${i + 1}. ${o.label}${o.description?.trim() ? ` — ${o.description.trim()}` : ''}`).join('\n')}`.trim(),
    buttons: [
      question.options.map((o, i) => ({ label: o.label, value: `imcb:${requestId}:${i}` })),
    ],
  };
}

export function imCallback(value: string): { requestId: string; optionIndex: number } | null {
  const m = /^imcb:(.+):(\d+)$/.exec(value);
  if (m === null) return null;
  const optionIndex = Number(m[2]);
  if (!Number.isInteger(optionIndex) || optionIndex < 0) return null;
  return { requestId: m[1] ?? '', optionIndex };
}

function turnRowsSince(stepRow: ImStepRow) {
  const since = stepRow.claimedAt ?? stepRow.createdAt;
  return gte(chiefMessage.createdAt, since);
}

function isNonTextAssistantRow(id: string, content: unknown): boolean {
  return (
    id.startsWith('attach-') ||
    id.startsWith('worker-attach-') ||
    askQuestionContentOf(content) !== null ||
    secretCardOf(content) !== null ||
    codeCardOf(content) !== null ||
    projectCreateCardOf(content) !== null ||
    connectorCardOf(content) !== null
  );
}

export function lastAssistantText(db: Db, stepRow: ImStepRow): string | null {
  const rows = db
    .select({ id: chiefMessage.id, content: chiefMessage.content })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, stepRow.buildId),
        eq(chiefMessage.role, 'assistant'),
        turnRowsSince(stepRow),
        sql`CASE WHEN json_valid(${chiefMessage.content}) THEN json_type(${chiefMessage.content}) != 'object' ELSE 0 END`,
      ),
    )
    .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
    .limit(20)
    .all();
  const chronological = [...rows].reverse();
  const ownSegments: string[] = [];
  for (const row of chronological) {
    if (!isChiefStepReplyId(row.id, stepRow.id)) continue;
    if (isNonTextAssistantRow(row.id, row.content)) continue;
    const text = extractText(row.content);
    if (text !== null && text.trim() !== '') ownSegments.push(text.trim());
  }
  if (ownSegments.length > 0) return ownSegments.join('\n\n');
  for (const row of rows) {
    if (isNonTextAssistantRow(row.id, row.content)) continue;
    const text = extractText(row.content);
    if (text !== null && text.trim() !== '') return text.trim();
  }
  return null;
}

export function turnFailureText(db: Db, locale: Locale, stepRow: ImStepRow): string {
  const row = db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(eq(chiefMessage.id, turnErrorId(stepRow.id)))
    .get();
  let message = '';
  if (typeof row?.content === 'string') {
    try {
      const parsed = JSON.parse(row.content) as { message?: unknown } | null;
      if (typeof parsed?.message === 'string') message = parsed.message;
    } catch (err) {
      console.warn('[im-formatting] failed to parse turn error payload', {
        stepId: stepRow.id,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const known = TURN_FAILURE_REASONS.find(([pattern]) => pattern.test(message));
  const scrubbed = known === undefined ? scrubFailureLine(message) : serverText(locale, known[1]);
  const sentence = scrubbed === '' ? serverText(locale, 'im_failure_unknown') : scrubbed;
  return serverText(locale, 'im_turn_failed', { reason: sentence });
}

export function blockFallbacks(db: Db, stepRow: ImStepRow): string[] {
  const rows = db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, stepRow.buildId),
        eq(chiefMessage.role, 'assistant'),
        turnRowsSince(stepRow),
        sql`json_valid(${chiefMessage.content}) AND json_extract(${chiefMessage.content}, '$.call.name') IN (${SHOW_DIFF_TOOL}, ${SHOW_CHART_TOOL})`,
      ),
    )
    .orderBy(chiefMessage.createdAt, sql`rowid`)
    .all();
  return rows.flatMap((row) => {
    const call = (row.content as { call?: { result?: unknown; isError?: boolean } } | null)?.call;
    if (call?.isError === true) return [];
    const text = extractText(call?.result);
    if (text === null) return [];
    try {
      const block = chatBlockSchema.safeParse(JSON.parse(text));
      return block.success ? [block.data.fallbackMarkdown] : [];
    } catch {
      return [];
    }
  });
}

export function unsentFinalAssistantText(
  db: Db,
  stepRow: ImStepRow,
  opts?: { isDirectUserTurn?: boolean },
): string | null {
  const effects = db
    .select({ createdAt: externalEffect.createdAt, payload: externalEffect.payload })
    .from(externalEffect)
    .where(and(eq(externalEffect.kind, 'im-send'), eq(externalEffect.stepId, stepRow.id)))
    .all();
  if (effects.length === 0) {
    const text = lastAssistantText(db, stepRow);
    return isStrictNoop(text, opts) ? null : text;
  }
  const sentTexts = new Set<string>();
  let lastNoticeAt = 0;
  let lastEffectIsCard = false;
  for (const effect of effects) {
    const payload =
      typeof effect.payload === 'object' && effect.payload !== null
        ? (effect.payload as Record<string, unknown>)
        : null;
    const requestId = typeof payload?.requestId === 'string' ? payload.requestId : null;
    if (requestId !== null) {
      const cardRow = db
        .select({ content: chiefMessage.content })
        .from(chiefMessage)
        .where(eq(chiefMessage.id, requestId))
        .get();
      const card = cardRow === undefined ? null : askQuestionContentOf(cardRow.content);
      if (card === null || card.status === 'pending' || card.parkedAt !== undefined) return null;
    }
    if (typeof payload?.text === 'string' && payload.text.trim() !== '') {
      sentTexts.add(payload.text.trim());
    }
    if (effect.createdAt >= lastNoticeAt) {
      lastNoticeAt = effect.createdAt;
      lastEffectIsCard = requestId !== null;
    }
  }
  const sinceClaim = turnRowsSince(stepRow);
  if (!lastEffectIsCard) {
    const turnCalls = db
      .select({ content: chiefMessage.content, createdAt: chiefMessage.createdAt })
      .from(chiefMessage)
      .where(
        and(
          eq(chiefMessage.threadId, stepRow.buildId),
          eq(chiefMessage.role, 'assistant'),
          sinceClaim,
          sql`json_valid(${chiefMessage.content}) AND json_extract(${chiefMessage.content}, '$.kind') = 'toolcall'`,
        ),
      )
      .all()
      .map((row) => ({ name: toolCallNameOf(row.content), createdAt: row.createdAt }));
    const workedAfterNotice = turnCalls.some(
      (row) => row.createdAt >= lastNoticeAt && !REPLY_ONLY_TOOL_RE.test(row.name),
    );
    if (!workedAfterNotice) return null;
  }
  const latestNoticeRow = db
    .select({ rowid: sql<number>`rowid` })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, stepRow.buildId),
        eq(chiefMessage.role, 'system'),
        sinceClaim,
        sql`json_valid(${chiefMessage.content}) AND json_extract(${chiefMessage.content}, '$.kind') = 'chief_notice'`,
      ),
    )
    .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
    .limit(1)
    .get();
  const candidates = db
    .select({
      id: chiefMessage.id,
      content: chiefMessage.content,
      createdAt: chiefMessage.createdAt,
      rowid: sql<number>`rowid`,
    })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, stepRow.buildId),
        eq(chiefMessage.role, 'assistant'),
        sinceClaim,
        sql`CASE WHEN json_valid(${chiefMessage.content}) THEN json_type(${chiefMessage.content}) != 'object' ELSE 0 END`,
      ),
    )
    .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
    .limit(20)
    .all();
  const isAfterLastNotice = (row: { createdAt: number; rowid: number }): boolean => {
    if (row.createdAt < lastNoticeAt) return false;
    if (
      row.createdAt === lastNoticeAt &&
      latestNoticeRow !== undefined &&
      row.rowid <= latestNoticeRow.rowid
    ) {
      return false;
    }
    return true;
  };
  const ownSegments: string[] = [];
  for (const row of [...candidates].reverse()) {
    if (!isChiefStepReplyId(row.id, stepRow.id)) continue;
    if (!isAfterLastNotice(row) || isNonTextAssistantRow(row.id, row.content)) continue;
    const raw = extractText(row.content);
    if (raw === null || raw.trim() === '') continue;
    const trimmed = raw.trim();
    if (sentTexts.has(trimmed)) continue;
    if (isStrictNoop(trimmed, opts)) continue;
    if (/\bnotify_user\b|\bprovenance\s*[:=]/i.test(trimmed)) continue;
    ownSegments.push(trimmed);
  }
  if (ownSegments.length > 0) return ownSegments.join('\n\n');
  for (const row of candidates) {
    if (isNonTextAssistantRow(row.id, row.content)) continue;
    const raw = extractText(row.content);
    if (raw === null || raw.trim() === '') continue;
    const trimmed = raw.trim();
    if (!isAfterLastNotice(row)) return null;
    if (sentTexts.has(trimmed)) return null;
    if (isStrictNoop(trimmed, opts)) return null;
    if (/\bprovenance\s*[:=]/i.test(trimmed)) return null;
    return trimmed;
  }
  return null;
}

function sniffExt(bytes: Buffer): string | null {
  const starts = (hex: string) => bytes.subarray(0, hex.length / 2).equals(Buffer.from(hex, 'hex'));
  if (starts('89504e470d0a1a0a')) return 'png';
  if (starts('ffd8ff')) return 'jpg';
  const head6 = bytes.subarray(0, 6).toString('latin1');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'gif';
  if (
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  )
    return 'webp';
  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    for (const ch of text) {
      const code = ch.charCodeAt(0);
      if (code < 32 && code !== 9 && code !== 10 && code !== 13) return null;
    }
    return 'txt';
  } catch {
    return null;
  }
}

export function storeInboundFile(
  db: Db,
  attachmentsDir: string,
  teamId: string,
  connId: string,
  file: ImInboundFile,
  index: number,
): { id: string; name: string; key: string } {
  const bytes = Buffer.from(file.dataBase64 ?? '', 'base64');
  const named = isValidFileName(file.name) ? file.name : `im-file-${index}`;
  const fileName = isAllowedAttachmentExt(extOf(named))
    ? named
    : `im-file-${index}.${sniffExt(bytes) ?? 'bin'}`;
  const mimeType = attachmentMime(fileName, bytes);
  validateAttachmentUpload({ db, teamId }, { fileName, mimeType, size: bytes.length });
  const id = newRecordId();
  const key = `${teamId}/${id}.${extOf(fileName)}`;
  writeAttachmentFile(attachmentsDir, key, bytes);
  try {
    db.insert(attachment)
      .values({
        id,
        teamId,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        createdBy: `im:${connId}`,
        fileName,
        mimeType,
        sizeBytes: bytes.length,
        storageKey: key,
        grantId: newRecordId(),
        scope: 'message',
        status: 'ready',
        createdAt: nowMs(),
      })
      .run();
  } catch (error) {
    rmSync(join(attachmentsDir, key), { force: true });
    throw error;
  }
  return { id, name: fileName, key };
}

export function inboundUserText(
  msg: ImInboundMessage,
  stored: { name: string; key: string }[],
): string {
  const tokens = stored.map((file) => `![${file.name}](attachment:${file.key})`);
  const text = msg.text.trim();
  return [...tokens, ...(text === '' ? [] : [text])].join('\n');
}

const RECAP_COMMAND = /^\/recap$/i;

const RECAP_REQUEST =
  '对方发来 /recap，想知道离开桌面端以后的情况。只根据这个对话最近几轮的内容，用 3 到 5 条短句列出：做完了什么、什么在等对方确认、出了什么错；没有的就不写。需要核对任务状态时可以查看，不要新建任务，也不要改动任何东西。用对方平时说的语言，只发纯文字要点。';

export function inboundPrompt(
  platform: ImPlatform,
  msg: ImInboundMessage,
  stored: { id: string; name: string }[],
  dropped: number,
): string {
  const where = msg.chat.kind === 'group' ? `群聊「${msg.chat.title ?? msg.chat.key}」` : '私聊';
  const who = msg.sender.name ?? `sender ${msg.sender.id}`;
  const lines = [
    `主人通过 ${platform} ${where}收到 ${who} 的消息。对方在等你回复，这不是后台事件：照平时一样处理，该建任务就建，该查就查，回复会发回同一个聊天。`,
    '',
    RECAP_COMMAND.test(msg.text.trim())
      ? RECAP_REQUEST
      : msg.text === ''
        ? '（这条消息没有文字，只有下面的附件。）'
        : msg.text,
  ];
  if (stored.length > 0) {
    lines.push('', '对方发来的附件（用 attachment 工具打开 attachment= 的 id）：');
    for (const file of stored) lines.push(`- ${file.name} attachment=${file.id}`);
  }
  if (dropped > 0) lines.push(`（另有 ${dropped} 个附件没有取到。）`);
  return lines.join('\n');
}
