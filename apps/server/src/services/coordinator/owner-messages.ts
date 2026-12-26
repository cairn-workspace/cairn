import { askUserAnswersText, replyQuoteText, stripTurnContext } from '@cairn/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { chiefMessage, chiefThread } from '../../db/schema.js';
import type { Db } from '../../db/types.js';
import { HttpError } from '../../lib/errors.js';
import { oarQuestionOwnerAnswerTexts } from '../oar/oar-control-plane-hooks.js';
import { isOwnerChiefMessageRow } from './coordinator-attachment-tool.js';
import { askQuestionContentOf } from './coordinator-question-store.js';
import {
  attachmentTokenByIdInOwnerText,
  type CoordinatorMcpDeps,
  currentTurnOwnerMessageIds,
} from './oar-coordinator-mcp-validation.js';

export function ownerTextOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        block !== null && typeof block === 'object' && 'text' in block
          ? String((block as { text: unknown }).text)
          : '',
      )
      .join('\n');
  }
  return '';
}

export function ownerSaidText(content: unknown): string {
  return replyQuoteText(stripTurnContext(ownerTextOf(content))).trim();
}

export interface OwnerMessage {
  readonly id: string;
  readonly text: string;
}

export function ownerMessages(db: Db, threadId: string, ids: readonly string[]): OwnerMessage[] {
  if (ids.length === 0) return [];
  return db
    .select()
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, threadId), inArray(chiefMessage.id, [...ids])))
    .all()
    .filter(
      (row) =>
        row.role === 'user' &&
        row.sentByAgent !== true &&
        (row.origin === null || row.origin === 'user'),
    )
    .map((row) => ({ id: row.id, text: ownerSaidText(row.content) }));
}

export function recordedMergeRequest(
  db: Db,
  threadId: string | null | undefined,
  messageId: string | null | undefined,
): OwnerMessage | null {
  if (threadId == null || messageId == null) return null;
  return ownerMessages(db, threadId, [messageId])[0] ?? null;
}

function stripAlreadyGrantedAttachmentTokens(
  text: string,
  teamId: string,
  alreadyGranted: ReadonlySet<string>,
): string {
  if (alreadyGranted.size === 0) return text;
  const tokens = attachmentTokenByIdInOwnerText(text, teamId);
  const linesToDrop = new Set<string>();
  for (const [id, token] of tokens) {
    if (alreadyGranted.has(id)) linesToDrop.add(token.trim());
  }
  if (linesToDrop.size === 0) return text;
  return text
    .split('\n')
    .filter((line) => !linesToDrop.has(line.trim()))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseExplicitOwnerMessageIds(raw: unknown): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new HttpError(400, 'steer_task ownerMessageIds must be an array of message ids');
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new HttpError(400, 'steer_task ownerMessageIds must contain non-empty message ids');
    }
    const id = item.trim();
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  return unique;
}

export function resolveSteerOwnerMessages(
  deps: CoordinatorMcpDeps,
  rawOwnerMessageIds: unknown,
  targetSessionId: string,
): { readonly ownerTexts: readonly string[]; readonly grantAttachmentIds: readonly string[] } {
  const explicitIds = parseExplicitOwnerMessageIds(rawOwnerMessageIds);
  const threadId = deps.threadId;
  if (explicitIds !== undefined) {
    if (explicitIds.length === 0) return { ownerTexts: [], grantAttachmentIds: [] };
    if (!threadId) {
      throw new HttpError(400, 'steer_task ownerMessageIds requires a conversation thread');
    }
  }
  if (!threadId) return { ownerTexts: [], grantAttachmentIds: [] };
  const targetIds = explicitIds ?? currentTurnOwnerMessageIds(deps, threadId);
  if (targetIds.length === 0) return { ownerTexts: [], grantAttachmentIds: [] };

  const thread = deps.db
    .select({ id: chiefThread.id })
    .from(chiefThread)
    .where(and(eq(chiefThread.id, threadId), eq(chiefThread.teamId, deps.teamId)))
    .get();
  if (thread === undefined) {
    if (explicitIds !== undefined) {
      throw new HttpError(400, `steer_task ownerMessageIds could not verify thread ${threadId}`);
    }
    return { ownerTexts: [], grantAttachmentIds: [] };
  }

  const rows = deps.db
    .select({
      id: chiefMessage.id,
      role: chiefMessage.role,
      content: chiefMessage.content,
      origin: chiefMessage.origin,
      sentByAgent: chiefMessage.sentByAgent,
    })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, threadId), inArray(chiefMessage.id, [...targetIds])))
    .all();
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const alreadyGranted = new Set<string>(
    deps.store.readSessionMetadata(targetSessionId)?.grantedAttachmentIds ?? [],
  );
  const ownerTexts: string[] = [];
  const granted = new Set<string>();

  for (const messageId of targetIds) {
    const row = rowById.get(messageId);
    let forwardText: string | null = null;
    let attachmentSourceText = '';
    if (row !== undefined && row.role === 'user' && isOwnerChiefMessageRow(row)) {
      const raw = stripTurnContext(ownerTextOf(row.content)).trim();
      forwardText = raw;
      attachmentSourceText = raw;
    } else if (row !== undefined && row.role === 'assistant' && row.sentByAgent !== true) {
      const card = askQuestionContentOf(row.content);
      if (
        card !== null &&
        card.status === 'answered' &&
        card.answeredBy !== 'coordinator' &&
        card.answers !== null
      ) {
        const ownerAnswerTexts = oarQuestionOwnerAnswerTexts(card).join('\n');
        forwardText = askUserAnswersText(card, card.answers).trim();
        attachmentSourceText = ownerAnswerTexts;
      }
    }
    if (forwardText === null) {
      if (explicitIds !== undefined) {
        throw new HttpError(
          400,
          `steer_task ownerMessageIds contains an invalid or non-owner message id: ${messageId}`,
        );
      }
      continue;
    }
    for (const [id] of attachmentTokenByIdInOwnerText(attachmentSourceText, deps.teamId)) {
      if (!alreadyGranted.has(id)) granted.add(id);
    }
    const cleaned = stripAlreadyGrantedAttachmentTokens(forwardText, deps.teamId, alreadyGranted);
    if (cleaned !== '') ownerTexts.push(cleaned);
  }
  return { ownerTexts, grantAttachmentIds: [...granted] };
}
