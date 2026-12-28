import type { StubRequest, StubResponse } from "nsh/test";

type Route = StubResponse | ((req: StubRequest) => StubResponse | Promise<StubResponse>);

const TEST_STREAM_PATH = "/api/teams/test-ws-stream";

function findOarRoute(routes: Record<string, Route>, sessionId: string): Route | undefined {
  const exact = `GET *api/oar/sessions/${sessionId}/events*`;
  if (exact in routes) return routes[exact];
  return routes["GET *api/oar/sessions/*/events*"];
}

function extractRecordsFrames(body: string, fallbackSessionId: string): string[] {
  const out: string[] = [];
  for (const line of body.split("\n")) {
    if (!line.startsWith("data:")) continue;
    try {
      const parsed = JSON.parse(line.slice(5).trim()) as { type?: string; sessionId?: string; records?: unknown[] };
      if (parsed.type === "records" && Array.isArray(parsed.records)) {
        out.push(
          JSON.stringify({
            type: "oar.records",
            sessionId: parsed.sessionId ?? fallbackSessionId,
            records: parsed.records,
          }),
        );
      }
    } catch {}
  }
  return out;
}

interface FakeConn {
  closed: boolean;
  queue: (string | null)[];
  waiter: ((value: string | null) => void) | null;
  timers: ReturnType<typeof setTimeout>[];
  push: (frame: string | null) => void;
  close: () => void;
}

export function createFakeTeamWs(routes: Record<string, Route>) {
  let connections = 0;
  const conns = new Map<string, FakeConn>();
  let lastSub: { sessionId: string; afterSeq: number; viewKind: string } | null = null;
  let prefetchedRes: { sessionId: string; res: StubResponse } | null = null;

  const evalRoute = async (sessionId: string, afterSeq: number, viewKind: string): Promise<StubResponse | null> => {
    const route = findOarRoute(routes, sessionId);
    if (!route) return null;
    const reqUrl = `https://cairn.test/api/oar/sessions/${encodeURIComponent(sessionId)}/events?viewKind=${viewKind}&afterSeq=${afterSeq}`;
    return typeof route === "function"
      ? await route({ method: "GET", url: reqUrl, headers: {} } as StubRequest)
      : route;
  };

  const ticketOf = (req: StubRequest): string => new URL(req.url).searchParams.get("ticket") ?? "";

  const openConn = (ticket: string): FakeConn => {
    const conn: FakeConn = {
      closed: false,
      queue: [JSON.stringify({ type: "hello", connectionId: ticket })],
      waiter: null,
      timers: [],
      push(frame) {
        if (conn.waiter) {
          const resolve = conn.waiter;
          conn.waiter = null;
          resolve(frame);
        } else {
          conn.queue.push(frame);
        }
      },
      close() {
        if (conn.closed) return;
        conn.closed = true;
        for (const timer of conn.timers) clearTimeout(timer);
        conn.timers.length = 0;
        conn.push(null);
      },
    };
    conns.set(ticket, conn);
    return conn;
  };

  return {
    connectionCount: () => connections,
    network: {
      "POST *api/auth/stream-ticket": async (): Promise<StubResponse> => {
        if (lastSub) {
          const probe = await evalRoute(lastSub.sessionId, lastSub.afterSeq, lastSub.viewKind);
          if (probe) {
            const status = probe.status ?? 200;
            if (status >= 500 || status === 0) {
              return { status: 503, body: {} };
            }
            prefetchedRes = { sessionId: lastSub.sessionId, res: probe };
          }
        }
        connections += 1;
        const ticket = `ws-${connections}`;
        openConn(ticket);
        return { status: 200, body: { ticket, testStreamPath: TEST_STREAM_PATH } };
      },
      "GET *api/teams/test-ws-stream*": async (req: StubRequest): Promise<StubResponse> => {
        const conn = conns.get(ticketOf(req));
        if (!conn) return { status: 200, body: { closed: true } };
        if (conn.queue.length > 0) {
          const frame = conn.queue.shift() ?? null;
          return { status: 200, body: frame === null ? { closed: true } : { frame } };
        }
        if (conn.closed) return { status: 200, body: { closed: true } };
        const frame = await new Promise<string | null>((resolve) => {
          conn.waiter = resolve;
        });
        return { status: 200, body: frame === null ? { closed: true } : { frame } };
      },
      "POST *api/teams/test-ws-stream*": async (req: StubRequest): Promise<StubResponse> => {
        const conn = conns.get(ticketOf(req));
        if (!conn || conn.closed) return { status: 200, body: { ok: false } };
        let raw = "";
        try {
          raw = (JSON.parse(req.body ?? "{}") as { frame?: string }).frame ?? "";
        } catch {
          return { status: 200, body: { ok: false } };
        }
        let msg: { type?: string; sessionId?: string; afterSeq?: number; viewKind?: string };
        try {
          msg = JSON.parse(raw) as typeof msg;
        } catch {
          return { status: 200, body: { ok: false } };
        }
        if (msg.type !== "oar.subscribe" || typeof msg.sessionId !== "string") {
          return { status: 200, body: { ok: true } };
        }
        const sessionId = msg.sessionId;
        const afterSeq = msg.afterSeq ?? 0;
        const viewKind = msg.viewKind ?? "worker";
        lastSub = { sessionId, afterSeq, viewKind };
        const res =
          prefetchedRes && prefetchedRes.sessionId === sessionId
            ? (() => {
                const hit = prefetchedRes.res;
                prefetchedRes = null;
                return hit;
              })()
            : await evalRoute(sessionId, afterSeq, viewKind);
        if (!res) return { status: 200, body: { ok: true } };
        if (res.status === 410) {
          conn.push(JSON.stringify({ type: "oar.expired", sessionId }));
          return { status: 200, body: { ok: true } };
        }
        const status = res.status ?? 200;
        if (status >= 500 || status === 0) {
          conn.close();
          return { status: 200, body: { ok: true } };
        }
        const parts = Array.isArray(res.parts) ? res.parts : [];
        let totalDelay = 0;
        for (const part of parts) {
          totalDelay += part.delay ?? 0;
          const body = typeof part.body === "string" ? part.body : "";
          const timer = setTimeout(() => {
            if (conn.closed) return;
            for (const frame of extractRecordsFrames(body, sessionId)) conn.push(frame);
          }, totalDelay);
          conn.timers.push(timer);
        }
        if (res.open === false) {
          const timer = setTimeout(() => {
            conn.close();
          }, totalDelay + 20);
          conn.timers.push(timer);
        }
        return { status: 200, body: { ok: true } };
      },
      "DELETE *api/teams/test-ws-stream*": (req: StubRequest): StubResponse => {
        conns.get(ticketOf(req))?.close();
        return { status: 200, body: { ok: true } };
      },
    } as Record<string, Route>,
  };
}
