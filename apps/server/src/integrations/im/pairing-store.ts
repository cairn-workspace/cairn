import type {
  ImConnectionStatus,
  ImDiagnosticEventKind,
  ImPairedSender,
  ImPairingRequestRecord,
  ImPlatform,
  Locale,
} from '@cairn/shared';
import { IM_PLATFORMS, serverText } from '@cairn/shared';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { imConnection, imPairingRequest } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { hashCredential } from '../../lib/hash.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import type { ImSendScope } from './delivery.js';
import {
  generatePairingCode,
  hasOwnerAccess,
  isAllowlistedSender,
  isPairingExpired,
  isValidPairingCode,
  PAIRING_MAX_PENDING,
} from './pairing.js';
import type { ImInboundMessage, ImOutboundMessage } from './types.js';

type ConnectionRow = typeof imConnection.$inferSelect;

interface ImPairingStoreDeps {
  db: Db;
  ownerAllowlist: Set<string>;
  imLocale: () => Locale;
  enqueueSend: (connId: string, rawMsg: ImOutboundMessage, scope?: ImSendScope) => void;
  recordDiagnostic: (
    row: Pick<ConnectionRow, 'id' | 'teamId' | 'platform'> | undefined,
    kind: ImDiagnosticEventKind,
    detail: string | null,
    status?: ImConnectionStatus | null,
  ) => void;
}

const isSupportedPlatform = (platform: string): platform is ImPlatform =>
  (IM_PLATFORMS as readonly string[]).includes(platform);

export function createImPairingStore(deps: ImPairingStoreDeps) {
  const pairedSenderOf = (row: ConnectionRow, senderId: string) =>
    row.pairedSenders.find((sender) => sender.id === senderId);

  const persistAllowlistedOwnerSender = (row: ConnectionRow, msg: ImInboundMessage): void => {
    if (msg.chat.kind !== 'direct' || !isAllowlistedSender(msg.sender.id, deps.ownerAllowlist))
      return;
    const existing = pairedSenderOf(row, msg.sender.id);
    if (existing !== undefined && existing.chatKey === msg.chat.key) return;
    const now = nowMs();
    const pairedSenders =
      existing === undefined
        ? [
            ...row.pairedSenders,
            { id: msg.sender.id, name: msg.sender.name, chatKey: msg.chat.key, addedAt: now },
          ]
        : row.pairedSenders.map((sender) =>
            sender.id === msg.sender.id
              ? { ...sender, name: msg.sender.name, chatKey: msg.chat.key }
              : sender,
          );
    deps.db
      .update(imConnection)
      .set({ pairedSenders, updatedAt: now })
      .where(eq(imConnection.id, row.id))
      .run();
  };

  const knownSender = (row: ConnectionRow, senderId: string): boolean =>
    pairedSenderOf(row, senderId) !== undefined ||
    isAllowlistedSender(senderId, deps.ownerAllowlist);

  const ownerAccessFor = (row: ConnectionRow, senderId: string): boolean =>
    hasOwnerAccess(pairedSenderOf(row, senderId), senderId, deps.ownerAllowlist);

  const hasPendingRoom = (row: ConnectionRow, now: number): boolean => {
    const activePendingCount = deps.db
      .select({ requestedAt: imPairingRequest.requestedAt })
      .from(imPairingRequest)
      .where(and(eq(imPairingRequest.connId, row.id), eq(imPairingRequest.status, 'pending')))
      .all()
      .filter((entry) => !isPairingExpired(entry.requestedAt, now)).length;
    if (activePendingCount >= PAIRING_MAX_PENDING) {
      deps.recordDiagnostic(row, 'inbound', 'pairing_limit_reached');
      return false;
    }
    return true;
  };

  const recordPairingRequest = (row: ConnectionRow, msg: ImInboundMessage): void => {
    const now = nowMs();
    const existing = deps.db
      .select()
      .from(imPairingRequest)
      .where(and(eq(imPairingRequest.connId, row.id), eq(imPairingRequest.senderId, msg.sender.id)))
      .get();
    if (existing !== undefined) {
      if (existing.status === 'pending' && !isPairingExpired(existing.requestedAt, now)) {
        deps.db
          .update(imPairingRequest)
          .set({ senderName: msg.sender.name, chatKey: msg.chat.key, updatedAt: now })
          .where(eq(imPairingRequest.id, existing.id))
          .run();
        return;
      }
      if (existing.status === 'rejected') return;
      if (!hasPendingRoom(row, now)) return;
      const code = generatePairingCode();
      deps.db
        .update(imPairingRequest)
        .set({
          senderName: msg.sender.name,
          chatKey: msg.chat.key,
          status: 'pending',
          codeHash: hashCredential(code),
          requestedAt: now,
          decidedAt: null,
          updatedAt: now,
        })
        .where(eq(imPairingRequest.id, existing.id))
        .run();
      deps.enqueueSend(
        row.id,
        {
          chatKey: msg.chat.key,
          text: `${serverText(deps.imLocale(), 'im_pairing_requested')} (${code})`,
          replyToMessageId: msg.messageId,
        },
        { kind: 'imConnection', id: row.id, dedupe: `pairing:${msg.sender.id}:${now}` },
      );
      return;
    }
    if (!hasPendingRoom(row, now)) return;
    const requestId = newRecordId();
    const code = generatePairingCode();
    deps.db
      .insert(imPairingRequest)
      .values({
        id: requestId,
        connId: row.id,
        senderId: msg.sender.id,
        senderName: msg.sender.name,
        chatKey: msg.chat.key,
        status: 'pending',
        codeHash: hashCredential(code),
        requestedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    deps.enqueueSend(
      row.id,
      {
        chatKey: msg.chat.key,
        text: `${serverText(deps.imLocale(), 'im_pairing_requested')} (${code})`,
        replyToMessageId: msg.messageId,
      },
      { kind: 'imConnection', id: row.id, dedupe: `pairing:${msg.sender.id}` },
    );
  };

  const listPairingRequests = (teamId: string): ImPairingRequestRecord[] => {
    const now = nowMs();
    const rows = deps.db
      .select({ request: imPairingRequest, platform: imConnection.platform })
      .from(imPairingRequest)
      .innerJoin(imConnection, eq(imPairingRequest.connId, imConnection.id))
      .where(and(eq(imConnection.teamId, teamId), inArray(imConnection.platform, IM_PLATFORMS)))
      .orderBy(desc(imPairingRequest.requestedAt))
      .limit(100)
      .all();
    return rows
      .filter(
        ({ request }) =>
          !(request.status === 'pending' && isPairingExpired(request.requestedAt, now)),
      )
      .map(({ request, platform }) => ({
        id: request.id,
        connId: request.connId,
        platform,
        senderId: request.senderId,
        senderName: request.senderName,
        chatKey: request.chatKey,
        status: request.status,
        requestedAt: request.requestedAt,
        decidedAt: request.decidedAt,
      }));
  };

  const decidePairingRequest = async (
    teamId: string,
    requestId: string,
    decision: 'approved' | 'rejected',
  ): Promise<ImPairingRequestRecord> => {
    const found = deps.db
      .select({ request: imPairingRequest, conn: imConnection })
      .from(imPairingRequest)
      .innerJoin(imConnection, eq(imPairingRequest.connId, imConnection.id))
      .where(eq(imPairingRequest.id, requestId))
      .get();
    if (
      found === undefined ||
      found.conn.teamId !== teamId ||
      !isSupportedPlatform(found.conn.platform)
    ) {
      throw new HttpError(404, `im pairing request ${requestId}`);
    }
    if (found.request.status !== 'pending') {
      throw new HttpError(409, 'pairing request already decided');
    }
    const now = nowMs();
    if (isPairingExpired(found.request.requestedAt, now)) {
      deps.db
        .update(imPairingRequest)
        .set({ codeHash: null, updatedAt: now })
        .where(eq(imPairingRequest.id, requestId))
        .run();
      throw new HttpError(410, 'pairing request expired');
    }
    deps.db.transaction(() => {
      deps.db
        .update(imPairingRequest)
        .set({ status: decision, codeHash: null, decidedAt: now, updatedAt: now })
        .where(eq(imPairingRequest.id, requestId))
        .run();
      if (decision === 'approved') {
        const sender: ImPairedSender = {
          id: found.request.senderId,
          name: found.request.senderName,
          chatKey: found.request.chatKey,
          addedAt: now,
        };
        const existing = found.conn.pairedSenders;
        if (!existing.some((entry) => entry.id === sender.id)) {
          deps.db
            .update(imConnection)
            .set({ pairedSenders: [...existing, sender], updatedAt: now })
            .where(eq(imConnection.id, found.conn.id))
            .run();
        }
      }
    });
    if (decision === 'approved') {
      deps.enqueueSend(
        found.conn.id,
        {
          chatKey: found.request.chatKey,
          text: serverText(deps.imLocale(), 'im_pairing_approved'),
        },
        { kind: 'imConnection', id: found.conn.id, dedupe: `paired:${found.request.senderId}` },
      );
    }
    const row = deps.db
      .select()
      .from(imPairingRequest)
      .where(eq(imPairingRequest.id, requestId))
      .get();
    if (row === undefined) throw new HttpError(404, `im pairing request ${requestId}`);
    return {
      id: row.id,
      connId: row.connId,
      platform: found.conn.platform,
      senderId: row.senderId,
      senderName: row.senderName,
      chatKey: row.chatKey,
      status: row.status,
      requestedAt: row.requestedAt,
      decidedAt: row.decidedAt,
    };
  };

  const approvePairingCode = async (
    teamId: string,
    rawCode: string,
  ): Promise<ImPairingRequestRecord> => {
    const normalized = rawCode.trim().toUpperCase();
    if (!isValidPairingCode(normalized)) {
      throw new HttpError(400, 'invalid pairing code');
    }
    const found = deps.db
      .select({ request: imPairingRequest })
      .from(imPairingRequest)
      .innerJoin(imConnection, eq(imPairingRequest.connId, imConnection.id))
      .where(
        and(
          eq(imPairingRequest.codeHash, hashCredential(normalized)),
          eq(imConnection.teamId, teamId),
        ),
      )
      .get();
    if (found === undefined) throw new HttpError(404, 'pairing code not found');
    const now = nowMs();
    if (isPairingExpired(found.request.requestedAt, now)) {
      deps.db
        .update(imPairingRequest)
        .set({ codeHash: null, updatedAt: now })
        .where(eq(imPairingRequest.id, found.request.id))
        .run();
      throw new HttpError(410, 'pairing code expired');
    }
    return decidePairingRequest(teamId, found.request.id, 'approved');
  };

  return {
    persistAllowlistedOwnerSender,
    knownSender,
    ownerAccessFor,
    recordPairingRequest,
    listPairingRequests,
    decidePairingRequest,
    approvePairingCode,
  };
}
