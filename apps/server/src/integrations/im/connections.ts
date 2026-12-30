import type {
  ImConnectionRecord,
  ImConnectionStatus,
  ImDiagnosticEvent,
  ImDiagnosticEventKind,
  ImPairedSender,
  ImPlatform,
  ImWechatLoginPoll,
  ImWechatLoginStart,
  Locale,
} from '@cairn/shared';
import { IM_PLATFORMS, redactPostText } from '@cairn/shared';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { externalEffect, imConnection, imPairingRequest, imTurnOrigin } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import type { KeySecretBox } from '../../lib/secret-box.js';
import {
  cancelPendingEffects,
  drainEffects,
  effectRegistry,
} from '../../runtime/actions/external-effects.js';
import type {
  ImAdapter,
  ImEnv,
  ImInboundAction,
  ImInboundMessage,
  ImLiveSession,
} from './types.js';

type ConnectionRow = typeof imConnection.$inferSelect;

const IM_DIAGNOSTICS_MAX_EVENTS = 50;

const isSupportedPlatform = (platform: string): platform is ImPlatform =>
  (IM_PLATFORMS as readonly string[]).includes(platform);

function sessionOffset(session: ImLiveSession): string | number | null {
  return typeof session.offset === 'function' ? session.offset() : null;
}

interface ImConnectionManagerDeps {
  db: Db;
  box: Pick<KeySecretBox, 'seal' | 'open'>;
  env: ImEnv;
  user: { id: string };
  adapters: Partial<Record<ImPlatform, ImAdapter>>;
  imLocale: () => Locale;
  live: Map<string, ImLiveSession>;
  mixed: Set<string>;
  pendingStatusTimers: Map<string, ReturnType<typeof setTimeout>>;
  onMessage: (connId: string, msg: ImInboundMessage) => void;
  onAction: (connId: string, action: ImInboundAction) => void;
  clearSendFailure: (connId: string) => void;
}

export function createImConnectionManager(deps: ImConnectionManagerDeps) {
  const diagnosticsByTeam = new Map<string, ImDiagnosticEvent[]>();

  const recordDiagnostic = (
    row: Pick<ConnectionRow, 'id' | 'teamId' | 'platform'> | undefined,
    kind: ImDiagnosticEventKind,
    detail: string | null,
    status: ImConnectionStatus | null = null,
  ): void => {
    if (row === undefined || !isSupportedPlatform(row.platform)) return;
    const trimmed = detail === null ? null : redactPostText(detail).slice(0, 500);
    const list = diagnosticsByTeam.get(row.teamId) ?? [];
    list.push({
      id: newRecordId(),
      teamId: row.teamId,
      connId: row.id,
      platform: row.platform,
      kind,
      status,
      detail: trimmed,
      at: nowMs(),
    });
    if (list.length > IM_DIAGNOSTICS_MAX_EVENTS) {
      list.splice(0, list.length - IM_DIAGNOSTICS_MAX_EVENTS);
    }
    diagnosticsByTeam.set(row.teamId, list);
  };

  const connRow = (connId: string): ConnectionRow | undefined =>
    deps.db.select().from(imConnection).where(eq(imConnection.id, connId)).get();

  const requireConn = (teamId: string, connId: string): ConnectionRow => {
    const row = connRow(connId);
    if (row === undefined || row.teamId !== teamId) {
      throw new HttpError(404, `im connection ${connId}`);
    }
    return row;
  };

  const wechatLoginAdapter = (): Required<Pick<ImAdapter, 'loginStart' | 'loginWait'>> => {
    const adapter = deps.adapters.wechat;
    if (adapter?.loginStart === undefined || adapter.loginWait === undefined) {
      throw new HttpError(400, 'wechat qr login is not available');
    }
    return {
      loginStart: adapter.loginStart.bind(adapter),
      loginWait: adapter.loginWait.bind(adapter),
    };
  };

  const recordOf = (row: ConnectionRow): ImConnectionRecord => ({
    id: row.id,
    platform: row.platform,
    accountLabel: row.accountLabel,
    status: row.status,
    statusDetail: row.statusDetail,
    pairedSenders: row.pairedSenders,
    lastSendError: row.lastSendError,
    lastSendErrorReason: row.lastSendErrorReason,
    createdAt: row.createdAt,
  });

  const markStatus = (connId: string, status: ImConnectionStatus, detail: string | null): void => {
    const row = connRow(connId);
    if (row === undefined) return;
    const trimmed = detail === null ? null : redactPostText(detail).slice(0, 500);
    if (row.status === status && row.statusDetail === trimmed) return;
    deps.db
      .update(imConnection)
      .set({ status, statusDetail: trimmed, updatedAt: nowMs() })
      .where(eq(imConnection.id, connId))
      .run();
    recordDiagnostic(row, 'status', trimmed, status);
  };

  const openFields = (row: ConnectionRow): Record<string, string> => {
    const parsed = JSON.parse(deps.box.open(row.secretCipher)) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') out[key] = value;
    }
    return out;
  };

  const savePollOffset = (connId: string, offset: string | number): string | null => {
    const row = connRow(connId);
    if (row === undefined) return null;
    const value = String(offset);
    if (row.pollOffset === value) return value;
    deps.db
      .update(imConnection)
      .set({ pollOffset: value, updatedAt: nowMs() })
      .where(eq(imConnection.id, connId))
      .run();
    return value;
  };

  const persistPollOffset = (connId: string, row: ConnectionRow): void => {
    const session = deps.live.get(connId);
    if (session === undefined) return;
    const offset = sessionOffset(session);
    if (offset === null) return;
    const saved = savePollOffset(connId, offset);
    if (saved !== null) row.pollOffset = saved;
  };

  const saveSecretField = (connId: string, key: string, value: string): void => {
    const row = connRow(connId);
    if (row === undefined) return;
    let fields: Record<string, string>;
    try {
      fields = openFields(row);
    } catch {
      return;
    }
    if (fields[key] === value) return;
    deps.db
      .update(imConnection)
      .set({
        secretCipher: deps.box.seal(JSON.stringify({ ...fields, [key]: value })),
        updatedAt: nowMs(),
      })
      .where(eq(imConnection.id, connId))
      .run();
  };

  const startConnection = async (connId: string): Promise<void> => {
    const row = connRow(connId);
    if (row === undefined) return;
    const adapter = deps.adapters[row.platform];
    if (adapter === undefined) {
      markStatus(connId, 'error', `no adapter for platform ${row.platform}`);
      return;
    }
    let fields: Record<string, string>;
    try {
      fields = openFields(row);
    } catch {
      markStatus(connId, 'error', 'stored credentials could not be opened');
      return;
    }
    if (row.pollOffset !== null && row.pollOffset !== '') {
      fields = { ...fields, pollOffset: row.pollOffset };
    }
    let session: ImLiveSession;
    try {
      session = await adapter.connect(
        fields,
        {
          onMessage: (msg) => deps.onMessage(connId, msg),
          onAction: (action) => deps.onAction(connId, action),
          onStatus: (status, detail) => markStatus(connId, status, detail ?? null),
          onOffset: (offset) => {
            savePollOffset(connId, offset);
          },
          onSecretField: (key, value) => saveSecretField(connId, key, value),
        },
        deps.env,
        { connId, locale: deps.imLocale() },
      );
    } catch (err) {
      const fresh = connRow(connId);
      if (fresh !== undefined && fresh.status !== 'expired' && fresh.status !== 'error') {
        markStatus(connId, 'error', err instanceof Error ? err.message : String(err));
      }
      return;
    }
    const fresh = connRow(connId);
    if (fresh === undefined || deps.live.get(connId) !== undefined) {
      await session.stop().catch(() => {});
      return;
    }
    deps.live.set(connId, session);
    void drainEffects(deps.db, effectRegistry).catch(() => {});
  };

  const listConnections = (teamId: string): ImConnectionRecord[] =>
    deps.db
      .select()
      .from(imConnection)
      .where(and(eq(imConnection.teamId, teamId), inArray(imConnection.platform, IM_PLATFORMS)))
      .orderBy(desc(imConnection.createdAt))
      .all()
      .map(recordOf);

  const createConnection = async (
    teamId: string,
    platform: ImPlatform,
    fields: Record<string, string>,
    opts?: { pairedSenders?: ImPairedSender[] },
  ): Promise<ImConnectionRecord> => {
    const adapter = deps.adapters[platform];
    if (adapter === undefined) {
      throw new HttpError(400, `im platform ${platform} is not available yet`);
    }
    const checked = await adapter.check(fields, { teamId });
    if (!checked.ok) throw new HttpError(400, checked.reason);
    const now = nowMs();
    const id = newRecordId();
    deps.db
      .insert(imConnection)
      .values({
        id,
        teamId,
        userId: deps.user.id,
        platform,
        accountLabel: checked.accountLabel,
        secretCipher: deps.box.seal(JSON.stringify(fields)),
        pairedSenders: opts?.pairedSenders ?? [],
        status: 'connecting',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    await startConnection(id);
    const row = connRow(id);
    if (row === undefined) throw new HttpError(500, 'im connection vanished');
    return recordOf(row);
  };

  const startWechatLogin = async (): Promise<ImWechatLoginStart> =>
    wechatLoginAdapter().loginStart(deps.env);

  const pollWechatLogin = async (teamId: string, loginId: string): Promise<ImWechatLoginPoll> => {
    const result = await wechatLoginAdapter().loginWait(loginId, deps.env);
    if (result.status !== 'done') return result;
    const scanner = result.fields.ilinkUserId?.trim() ?? '';
    const pairedSenders: ImPairedSender[] =
      scanner === '' ? [] : [{ id: scanner, name: null, chatKey: scanner, addedAt: nowMs() }];
    const connection = await createConnection(teamId, 'wechat', result.fields, { pairedSenders });
    return { status: 'done', connection };
  };

  const deleteConnection = async (teamId: string, connId: string): Promise<{ ok: true }> => {
    requireConn(teamId, connId);
    const session = deps.live.get(connId);
    deps.live.delete(connId);
    const connOrigins = deps.db
      .select({ stepId: imTurnOrigin.stepId })
      .from(imTurnOrigin)
      .where(eq(imTurnOrigin.connId, connId))
      .all();
    for (const origin of connOrigins) deps.mixed.add(origin.stepId);
    deps.db.delete(imTurnOrigin).where(eq(imTurnOrigin.connId, connId)).run();
    cancelPendingEffects(
      deps.db,
      and(
        eq(externalEffect.kind, 'im-send'),
        sql`json_extract(${externalEffect.payload}, '$.connId') = ${connId}`,
      ),
    );
    deps.db.delete(imPairingRequest).where(eq(imPairingRequest.connId, connId)).run();
    deps.db.delete(imConnection).where(eq(imConnection.id, connId)).run();
    if (session !== undefined) await session.stop().catch(() => {});
    return { ok: true };
  };

  const reconnectConnection = async (
    teamId: string,
    connId: string,
  ): Promise<ImConnectionRecord> => {
    const row = requireConn(teamId, connId);
    if (!isSupportedPlatform(row.platform)) {
      throw new HttpError(400, `im platform ${row.platform} is not supported`);
    }
    const session = deps.live.get(connId);
    if (session !== undefined) {
      deps.live.delete(connId);
      await session.stop().catch(() => {});
    }
    deps.clearSendFailure(connId);
    markStatus(connId, 'connecting', null);
    await startConnection(row.id);
    const fresh = connRow(connId);
    if (fresh === undefined) throw new HttpError(404, `im connection ${connId}`);
    return recordOf(fresh);
  };

  const listDiagnostics = (
    teamId: string,
    opts?: { connId?: string; limit?: number },
  ): ImDiagnosticEvent[] => {
    const all = diagnosticsByTeam.get(teamId) ?? [];
    const connFilter = opts?.connId?.trim();
    const filtered =
      connFilter !== undefined && connFilter !== ''
        ? all.filter((ev) => ev.connId === connFilter)
        : all;
    const rawLimit = opts?.limit ?? IM_DIAGNOSTICS_MAX_EVENTS;
    const truncated = Math.trunc(rawLimit);
    const limit =
      Number.isFinite(rawLimit) && truncated >= 1
        ? Math.min(truncated, IM_DIAGNOSTICS_MAX_EVENTS)
        : IM_DIAGNOSTICS_MAX_EVENTS;
    return filtered.slice(-limit).reverse();
  };

  const resume = async (): Promise<void> => {
    const rows = deps.db
      .select()
      .from(imConnection)
      .where(
        and(
          inArray(imConnection.status, ['connecting', 'ready', 'degraded']),
          inArray(imConnection.platform, IM_PLATFORMS),
        ),
      )
      .all();
    for (const row of rows) {
      await startConnection(row.id).catch(() => {});
    }
    await drainEffects(deps.db, effectRegistry).catch(() => {});
  };

  const shutdown = async (): Promise<void> => {
    for (const timer of deps.pendingStatusTimers.values()) clearTimeout(timer);
    deps.pendingStatusTimers.clear();
    const sessions = [...deps.live.values()];
    deps.live.clear();
    for (const session of sessions) {
      await session.stop().catch(() => {});
    }
  };

  return {
    connRow,
    recordDiagnostic,
    markStatus,
    persistPollOffset,
    listConnections,
    createConnection,
    startWechatLogin,
    pollWechatLogin,
    deleteConnection,
    reconnectConnection,
    listDiagnostics,
    resume,
    shutdown,
  };
}
