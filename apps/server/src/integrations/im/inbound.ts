import type { ImConnectionStatus, ImDiagnosticEventKind, Locale } from '@cairn/shared';
import { serverText } from '@cairn/shared';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import type { imConnection } from '../../db/schema.js';
import { imSeenInbound } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { findPendingCardChoice } from './cards.js';
import type { ImSendScope } from './delivery.js';
import { storeInboundFile } from './formatting.js';
import type {
  ImInboundAction,
  ImInboundMessage,
  ImLiveSession,
  ImOutboundMessage,
} from './types.js';

type ConnectionRow = typeof imConnection.$inferSelect;

interface ImInboundHandlerDeps {
  db: Db;
  attachmentsDir: string;
  live: Map<string, ImLiveSession>;
  imLocale: () => Locale;
  connRow: (connId: string) => ConnectionRow | undefined;
  persistPollOffset: (connId: string, row: ConnectionRow) => void;
  persistAllowlistedOwnerSender: (row: ConnectionRow, msg: ImInboundMessage) => void;
  knownSender: (row: ConnectionRow, senderId: string) => boolean;
  ownerAccessFor: (row: ConnectionRow, senderId: string) => boolean;
  recordPairingRequest: (row: ConnectionRow, msg: ImInboundMessage) => void;
  recordDiagnostic: (
    row: Pick<ConnectionRow, 'id' | 'teamId' | 'platform'> | undefined,
    kind: ImDiagnosticEventKind,
    detail: string | null,
    status?: ImConnectionStatus | null,
  ) => void;
  markNoticeSenderReachable: (
    connId: string,
    chat: ImInboundMessage['chat'],
    senderId: string,
  ) => void;
  enqueueSend: (connId: string, rawMsg: ImOutboundMessage, scope?: ImSendScope) => void;
  answerCard: (connId: string, row: ConnectionRow, action: ImInboundAction) => void;
  handleStopCommand: (connId: string, row: ConnectionRow, msg: ImInboundMessage) => void;
  handleDirectTaskCommand: (
    connId: string,
    row: ConnectionRow,
    msg: ImInboundMessage,
    seqNum: number,
    directContent: string,
  ) => boolean;
  coalesceOrEnqueueInbound: (
    connId: string,
    row: ConnectionRow,
    msg: ImInboundMessage,
    stored: { id: string; name: string; key: string }[],
    dropped: number,
  ) => void;
}

export function createImInboundHandler(deps: ImInboundHandlerDeps) {
  const rememberInbound = (connId: string, messageId: string): boolean => {
    const res = deps.db
      .insert(imSeenInbound)
      .values({ connId, messageId, createdAt: nowMs() })
      .onConflictDoNothing()
      .run();
    if (res.changes === 0) return false;
    const cutoff = deps.db
      .select({ createdAt: imSeenInbound.createdAt })
      .from(imSeenInbound)
      .where(eq(imSeenInbound.connId, connId))
      .orderBy(desc(imSeenInbound.createdAt), desc(imSeenInbound.messageId))
      .limit(1)
      .offset(500)
      .get();
    if (cutoff !== undefined) {
      deps.db
        .delete(imSeenInbound)
        .where(
          and(
            eq(imSeenInbound.connId, connId),
            sql`${imSeenInbound.createdAt} < ${cutoff.createdAt}`,
          ),
        )
        .run();
    }
    return true;
  };

  const onMessage = (connId: string, msg: ImInboundMessage): void => {
    const session = deps.live.get(connId);
    const row = deps.connRow(connId);
    if (session === undefined || row === undefined) return;
    deps.persistPollOffset(connId, row);
    deps.persistAllowlistedOwnerSender(row, msg);
    if (!rememberInbound(connId, msg.messageId)) return;
    const paired = deps.knownSender(row, msg.sender.id);
    if (paired) deps.markNoticeSenderReachable(connId, msg.chat, msg.sender.id);
    deps.recordDiagnostic(
      row,
      'inbound',
      `kind=${msg.chat.kind} paired=${paired ? 'yes' : 'no'} files=${msg.images.length + msg.files.length}`,
    );
    if (!paired) {
      deps.recordPairingRequest(row, msg);
      return;
    }
    const ownerAccess = deps.ownerAccessFor(row, msg.sender.id);
    if (msg.images.length === 0 && msg.files.length === 0 && msg.text.trim() !== '') {
      const cardChoice = findPendingCardChoice(deps.db, connId, msg.chat.key, msg.text);
      if (cardChoice !== null) {
        deps.answerCard(connId, row, {
          chat: msg.chat,
          sender: msg.sender,
          value: `imcb:${cardChoice.requestId}:${cardChoice.optionIndex}`,
          messageId: msg.messageId,
        });
        return;
      }
      if (/^(stop|cancel)$/i.test(msg.text.trim())) {
        if (!ownerAccess) {
          deps.enqueueSend(
            connId,
            {
              chatKey: msg.chat.key,
              text: serverText(deps.imLocale(), 'im_owner_access_required'),
              replyToMessageId: msg.messageId,
            },
            { kind: 'imConnection', id: connId, dedupe: `admin-denied:${msg.messageId}` },
          );
          return;
        }
        deps.handleStopCommand(connId, row, msg);
        return;
      }
      const directMatch =
        /^\/to\s+#?(\d+)\s+([\s\S]+)$/i.exec(msg.text.trim()) ??
        /^#(\d+)\s+([\s\S]+)$/.exec(msg.text.trim());
      if (directMatch !== null) {
        if (!ownerAccess) {
          deps.enqueueSend(
            connId,
            {
              chatKey: msg.chat.key,
              text: serverText(deps.imLocale(), 'im_owner_access_required'),
              replyToMessageId: msg.messageId,
            },
            { kind: 'imConnection', id: connId, dedupe: `admin-denied:${msg.messageId}` },
          );
          return;
        }
        const seqNum = Number(directMatch[1]);
        const directContent = (directMatch[2] ?? '').trim();
        if (deps.handleDirectTaskCommand(connId, row, msg, seqNum, directContent)) {
          return;
        }
      }
    }
    const stored: { id: string; name: string; key: string }[] = [];
    let dropped = 0;
    for (const [index, file] of [...msg.images, ...msg.files].entries()) {
      if (file.dataBase64 === null) {
        dropped += 1;
        continue;
      }
      try {
        stored.push(
          storeInboundFile(deps.db, deps.attachmentsDir, row.teamId, connId, file, index),
        );
      } catch {
        dropped += 1;
      }
    }
    deps.coalesceOrEnqueueInbound(connId, row, msg, stored, dropped);
  };

  const onAction = (connId: string, action: ImInboundAction): void => {
    const session = deps.live.get(connId);
    const row = deps.connRow(connId);
    if (session === undefined || row === undefined) return;
    deps.persistPollOffset(connId, row);
    if (!rememberInbound(connId, action.messageId)) return;
    const paired = deps.knownSender(row, action.sender.id);
    deps.recordDiagnostic(
      row,
      'action',
      `kind=${action.chat.kind} paired=${paired ? 'yes' : 'no'}`,
    );
    if (!paired) return;
    deps.answerCard(connId, row, action);
  };

  return {
    onMessage,
    onAction,
  };
}
