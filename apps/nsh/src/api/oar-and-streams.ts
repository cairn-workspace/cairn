import { connect as wsConnect, type WebSocketConnection } from "websocket";

type StreamConnection = Pick<WebSocketConnection, "read" | "write" | "close">;
import {
  authStreamTicketPath,
  chiefThreadContextBreakdownPath,
  chiefThreadModelPath,
  chiefThreadPath,
  oarApprovalPath,
  oarRecordPath,
  oarSessionAccountPath,
  oarSessionContextBreakdownPath,
  oarSessionHandoffPath,
  oarSessionHandoffTargetsPath,
  oarSessionInputPath,
  oarSessionModelPath,
  oarSessionPath,
  oarSessionRecordsPath,
  oarSessionStopPath,
  streamConversationsPath,
} from "../../../../packages/shared/src/protocol/client-api/index";
import type {
  CairnContextUsage,
  CairnConversationModel,
  CairnOarSession,
  ContextBreakdownResponse,
  HostConfig,
  MessageArrival,
  OarHandoffResponse,
  OarHandoffTarget,
  OarStreamRecord,
} from "./types";
import { cairnFetch } from "./http";

export async function fetchOarRecords(
  host: HostConfig,
  sessionId: string,
  limit?: number,
  beforeSeq?: number,
  afterSeq?: number,
): Promise<{ records: OarStreamRecord[]; nativeAgents: string[][]; latestGlobalSeq: number; nextBeforeSeq?: number | null }> {
  const data = await cairnFetch<{
    records?: OarStreamRecord[];
    summary?: { subagentPaths?: string[][] };
    latestGlobalSeq?: number;
    nextBeforeSeq?: number | null;
  }>(host, oarSessionRecordsPath(sessionId, { viewKind: "worker", limit, beforeSeq, afterSeq, fold: afterSeq === undefined ? "1" : undefined }));
  return {
    nativeAgents: Array.isArray(data.summary?.subagentPaths)
      ? data.summary.subagentPaths.filter(
          (p) => Array.isArray(p) && p.every((x) => typeof x === "string"),
        )
      : [],
    records: Array.isArray(data.records) ? data.records : [],
    latestGlobalSeq: typeof data.latestGlobalSeq === "number" ? data.latestGlobalSeq : 0,
    ...(data.nextBeforeSeq === null
      ? { nextBeforeSeq: null }
      : typeof data.nextBeforeSeq === "number"
        ? { nextBeforeSeq: data.nextBeforeSeq }
        : {}),
  };
}

export async function fetchOarRecord(
  host: HostConfig,
  sessionId: string,
  globalSeq: number,
): Promise<OarStreamRecord | null> {
  const data = await cairnFetch<{ record?: OarStreamRecord | null }>(
    host,
    oarRecordPath(sessionId, globalSeq),
  );
  return data?.record ?? null;
}

export interface SendOarInputResult {
  ok?: boolean;
  queued?: boolean;
  reason?: string;
}

export function sendOarInput(
  host: HostConfig,
  sessionId: string,
  text: string,
  clientMessageId: string,
  arrival?: MessageArrival,
): Promise<SendOarInputResult> {
  return cairnFetch<SendOarInputResult>(host, oarSessionInputPath(sessionId), {
    method: "POST",
    body: { text, clientMessageId, ...(arrival ? { arrival } : {}) },
  });
}

export function withdrawOarInput(
  host: HostConfig,
  sessionId: string,
  clientMessageId: string,
): Promise<unknown> {
  return cairnFetch(
    host,
    oarSessionInputPath(sessionId, clientMessageId),
    { method: "DELETE" },
  );
}

export function stopOarSession(host: HostConfig, sessionId: string): Promise<unknown> {
  return cairnFetch(host, oarSessionStopPath(sessionId), {
    method: "POST",
    body: {},
  });
}

export async function fetchOarHandoffTargets(
  host: HostConfig,
  sessionId: string,
): Promise<OarHandoffTarget[]> {
  const data = await cairnFetch<{ targets?: OarHandoffTarget[] }>(
    host,
    oarSessionHandoffTargetsPath(sessionId),
  );
  return Array.isArray(data?.targets) ? data.targets : [];
}

export function handoffOarSession(
  host: HostConfig,
  sessionId: string,
  body: { machineId: string; accountId?: string },
): Promise<OarHandoffResponse> {
  return cairnFetch<OarHandoffResponse>(
    host,
    oarSessionHandoffPath(sessionId),
    {
      method: "POST",
      body,
    },
  );
}

export function setOarModel(
  host: HostConfig,
  sessionId: string,
  model: { provider: string; modelId: string; thinkingLevel?: string | null; serviceTier?: string | null } | null,
): Promise<{ applied?: "now" | "next_turn" }> {
  return cairnFetch(host, oarSessionModelPath(sessionId), {
    method: "PUT",
    body: {
      model: model ? { ...model, thinkingLevel: model.thinkingLevel ?? null } : null,
    },
  });
}

export async function fetchOarSession(
  host: HostConfig,
  sessionId: string,
): Promise<CairnOarSession | null> {
  const res = await cairnFetch<{ session?: CairnOarSession | null }>(
    host,
    oarSessionPath(sessionId),
  );
  return res.session ?? null;
}

export function switchOarSessionAccount(
  host: HostConfig,
  sessionId: string,
  accountId: string,
): Promise<{ ok: true; restarted: boolean; session: CairnOarSession }> {
  return cairnFetch(host, oarSessionAccountPath(sessionId), {
    method: "PUT",
    body: { accountId },
  });
}

export interface StreamTicketReply {
  ticket?: string;
  transport?: string;
  testStreamPath?: string;
}

export async function requestStreamTicket(host: HostConfig): Promise<StreamTicketReply | null> {
  try {
    return await cairnFetch<StreamTicketReply>(host, authStreamTicketPath(), { method: "POST" });
  } catch {
    return null;
  }
}

export async function followStreamConversations(
  host: HostConfig,
  connectionId: string,
  conversationIds: string[],
  revision: number,
): Promise<boolean> {
  try {
    await cairnFetch(host, streamConversationsPath(connectionId), {
      method: "PUT",
      body: { conversationIds, revision },
    });
    return true;
  } catch {
    return false;
  }
}

export function fetchThreadStatus(
  host: HostConfig,
  teamId: string,
  threadId: string,
): Promise<{ conversationModel?: CairnConversationModel | null; context?: CairnContextUsage | null }> {
  return cairnFetch(
    host,
    chiefThreadPath(teamId, threadId),
  );
}

export function fetchOarModel(host: HostConfig, sessionId: string): Promise<CairnConversationModel> {
  return cairnFetch(host, oarSessionModelPath(sessionId));
}

export function setThreadModel(
  host: HostConfig,
  teamId: string,
  threadId: string,
  model: { provider: string; modelId: string; thinkingLevel?: string | null; serviceTier?: string | null } | null,
): Promise<unknown> {
  return cairnFetch(
    host,
    chiefThreadModelPath(teamId, threadId),
    {
      method: "PUT",
      
      body: {
        model: model ? { ...model, thinkingLevel: model.thinkingLevel ?? null } : null,
      },
    },
  );
}

export interface TeamStreamHandlers {
  onStatus?: (connected: boolean) => void;
  onHello?: (connectionId: string, teamSeq?: number) => void;
  onConversationEvent?: (conversationId: string, event: Record<string, unknown>) => void;
  onNotification?: (event: Record<string, unknown>) => void;
  onTeamEvent?: (event: Record<string, unknown>) => void;
  onOarRecords?: (sessionId: string, records: OarStreamRecord[]) => void;
  onOarExpired?: (sessionId: string) => void;
}

export interface TeamStreamHandle {
  close: () => void;
  send: (frame: string) => boolean;
  reconnectNow: () => void;
}

const TEAM_WS_SILENCE_LIMIT_MS = 45_000;

export function connectTeamStream(
  host: HostConfig,
  teamId: string,
  handlers: TeamStreamHandlers,
): TeamStreamHandle {
  let closed = false;
  let activeConn: StreamConnection | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let silenceTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;

  const clearSilenceTimer = () => {
    if (silenceTimer) {
      clearTimeout(silenceTimer);
      silenceTimer = null;
    }
  };

  const armSilenceTimer = (conn: StreamConnection) => {
    clearSilenceTimer();
    if (closed) return;
    silenceTimer = setTimeout(() => {
      silenceTimer = null;
      if (activeConn === conn && !closed) void conn.close().catch(() => {});
    }, TEAM_WS_SILENCE_LIMIT_MS);
  };

  const scheduleReconnect = () => {
    if (closed) return;
    const delays = [2000, 5000, 10000];
    const delay = delays[Math.min(attempt, delays.length - 1)];
    attempt += 1;
    retryTimer = setTimeout(() => {
      void runLoop();
    }, delay);
  };

  const dispatchEvent = (ev: Record<string, unknown>) => {
    if (ev.type === "hello" && typeof ev.connectionId === "string") {
      handlers.onHello?.(ev.connectionId, typeof ev.teamSeq === "number" ? ev.teamSeq : undefined);
    } else if (
      ev.type === "conversation" &&
      typeof ev.conversationId === "string" &&
      ev.event &&
      typeof ev.event === "object"
    ) {
      handlers.onConversationEvent?.(ev.conversationId, ev.event as Record<string, unknown>);
    } else if (ev.type === "notification") {
      handlers.onNotification?.(ev);
    } else if (ev.type === "oar.records" && typeof ev.sessionId === "string" && Array.isArray(ev.records)) {
      handlers.onOarRecords?.(ev.sessionId, ev.records as OarStreamRecord[]);
    } else if (ev.type === "oar.expired" && typeof ev.sessionId === "string") {
      handlers.onOarExpired?.(ev.sessionId);
    } else if (ev.type !== "ping") {
      handlers.onTeamEvent?.(ev);
    }
  };

  const runLoop = async () => {
    if (closed) return;
    try {
      const ticketReply = await requestStreamTicket(host);
      if (closed) return;
      const ticket = ticketReply?.ticket;
      if (!ticket) {
        handlers.onStatus?.(false);
        scheduleReconnect();
        return;
      }
      const cleanOrigin = host.url.replace(/\/+$/, "");
      const wsBase = cleanOrigin.replace(/^http/i, "ws");
      const url = `${wsBase}/api/teams/${encodeURIComponent(teamId)}/stream?ticket=${encodeURIComponent(ticket)}`;
      const conn: StreamConnection = ticketReply.testStreamPath
        ? (() => {
            let localClosed = false;
            let wakeRead: (() => void) | null = null;
            let pendingNudge = false;
            const nudgeRead = () => {
              const fn = wakeRead;
              if (fn) {
                wakeRead = null;
                fn();
              } else {
                pendingNudge = true;
              }
            };
            return {
              read: async () => {
                while (!localClosed && !closed) {
                  pendingNudge = false;
                  const res = await cairnFetch<{
                    frame?: string | null;
                    closed?: boolean;
                    empty?: boolean;
                    nextDelayMs?: number;
                  }>(
                    host,
                    `${ticketReply.testStreamPath}?ticket=${encodeURIComponent(ticket)}`,
                  );
                  if (res.closed) return null;
                  if (res.empty) {
                    if (pendingNudge) continue;
                    await new Promise<void>((resolve) => {
                      let timer: ReturnType<typeof setTimeout> | null = null;
                      const done = () => {
                        if (timer !== null) {
                          clearTimeout(timer);
                          timer = null;
                        }
                        if (wakeRead === done) wakeRead = null;
                        resolve();
                      };
                      wakeRead = done;
                      if (typeof res.nextDelayMs === "number") {
                        timer = setTimeout(done, Math.max(5, res.nextDelayMs));
                      }
                    });
                    continue;
                  }
                  return res.frame ?? null;
                }
                return null;
              },
              write: async (frame: string) => {
                await cairnFetch(host, `${ticketReply.testStreamPath}?ticket=${encodeURIComponent(ticket)}`, {
                  method: "POST",
                  body: { frame },
                });
                nudgeRead();
              },
              close: async () => {
                localClosed = true;
                nudgeRead();
                await cairnFetch(host, `${ticketReply.testStreamPath}?ticket=${encodeURIComponent(ticket)}`, {
                  method: "DELETE",
                }).catch(() => {});
              },
            };
          })()
        : await wsConnect(url, {
            headers: {
              Origin: cleanOrigin,
              Authorization: `Bearer ${host.token}`,
            },
          });
      if (closed) {
        void conn.close().catch(() => {});
        return;
      }
      activeConn = conn;
      attempt = 0;
      armSilenceTimer(conn);
      handlers.onStatus?.(true);

      while (!closed) {
        const frame = await conn.read();
        if (frame === null || closed) break;
        armSilenceTimer(conn);
        if (typeof frame !== "string") continue;
        try {
          const parsed = JSON.parse(frame) as Record<string, unknown>;
          
          if (typeof parsed.data === "string" && parsed.data.trim().startsWith("{")) {
            dispatchEvent(JSON.parse(parsed.data) as Record<string, unknown>);
          } else {
            dispatchEvent(parsed);
          }
        } catch {
        }
      }
    } catch {
    } finally {
      clearSilenceTimer();
      activeConn = null;
      handlers.onStatus?.(false);
      if (!closed) scheduleReconnect();
    }
  };

  void runLoop();

  return {
    close: () => {
      closed = true;
      clearSilenceTimer();
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (activeConn) {
        const c = activeConn;
        activeConn = null;
        void c.close().catch(() => {});
      }
    },
    send: (frame: string) => {
      if (closed || !activeConn) return false;
      void activeConn.write(frame).catch(() => {});
      return true;
    },
    reconnectNow: () => {
      if (closed || !activeConn) return;
      const c = activeConn;
      void c.close().catch(() => {});
    },
  };
}

export type ApprovalAnswer = { kind: "allow_once" | "reject" | "cancel" } | { kind: "option"; optionId: string };

export function answerApproval(
  host: HostConfig,
  sessionId: string,
  requestId: string,
  answer: ApprovalAnswer,
): Promise<unknown> {
  return cairnFetch(host, oarApprovalPath(sessionId, requestId), {
    method: "POST",
    body: answer,
  });
}

export function fetchChiefContextBreakdown(
  host: HostConfig,
  teamId: string,
  threadId: string,
): Promise<ContextBreakdownResponse> {
  return cairnFetch<ContextBreakdownResponse>(
    host,
    chiefThreadContextBreakdownPath(teamId, threadId),
  );
}

export function fetchOarContextBreakdown(
  host: HostConfig,
  sessionId: string,
): Promise<ContextBreakdownResponse> {
  return cairnFetch<ContextBreakdownResponse>(
    host,
    oarSessionContextBreakdownPath(sessionId),
  );
}


