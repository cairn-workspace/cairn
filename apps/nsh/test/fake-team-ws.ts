import type { StubRequest, StubResponse } from "nsh/test";

type Route = StubResponse | ((req: StubRequest) => StubResponse);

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

export function createFakeTeamWs(routes: Record<string, Route>) {
  let connections = 0;

  const connect = async (_url: string) => {
    connections += 1;
    const connId = `ws-${connections}`;
    let closed = false;
    const queue: (string | null)[] = [JSON.stringify({ type: "hello", connectionId: connId })];
    let waiter: ((value: string | null) => void) | null = null;
    const timers: ReturnType<typeof setTimeout>[] = [];

    const push = (frame: string | null) => {
      if (waiter) {
        const resolve = waiter;
        waiter = null;
        resolve(frame);
      } else {
        queue.push(frame);
      }
    };

    const close = async () => {
      if (closed) return;
      closed = true;
      for (const timer of timers) clearTimeout(timer);
      timers.length = 0;
      push(null);
    };

    const read = () => {
      if (queue.length > 0) return Promise.resolve(queue.shift() ?? null);
      if (closed) return Promise.resolve(null);
      return new Promise<string | null>((resolve) => {
        waiter = resolve;
      });
    };

    const write = async (raw: string) => {
      if (closed) return;
      let msg: { type?: string; sessionId?: string; afterSeq?: number; viewKind?: string };
      try {
        msg = JSON.parse(raw) as typeof msg;
      } catch {
        return;
      }
      if (msg.type !== "oar.subscribe" || typeof msg.sessionId !== "string") return;
      const route = findOarRoute(routes, msg.sessionId);
      if (!route) return;
      const reqUrl = `https://cairn.test/api/oar/sessions/${encodeURIComponent(msg.sessionId)}/events?viewKind=${msg.viewKind ?? "worker"}&afterSeq=${msg.afterSeq ?? 0}`;
      const res = typeof route === "function"
        ? route({ method: "GET", url: reqUrl, headers: {} } as StubRequest)
        : route;
      if (res.status === 410) {
        push(JSON.stringify({ type: "oar.expired", sessionId: msg.sessionId }));
        return;
      }
      const status = res.status ?? 200;
      if (status >= 500 || status === 0) {
        void close();
        return;
      }
      const parts = Array.isArray(res.parts) ? res.parts : [];
      let totalDelay = 0;
      for (const part of parts) {
        totalDelay += part.delay ?? 0;
        const body = typeof part.body === "string" ? part.body : "";
        const timer = setTimeout(() => {
          if (closed) return;
          for (const f of extractRecordsFrames(body, msg.sessionId!)) push(f);
        }, totalDelay);
        timers.push(timer);
      }
      if (res.open === false) {
        const timer = setTimeout(() => {
          void close();
        }, totalDelay + 20);
        timers.push(timer);
      }
    };

    return { read, write, close };
  };

  return {
    connectionCount: () => connections,
    network: {
      "POST *api/auth/stream-ticket": { status: 200, body: { ticket: "ws-ticket" } } as StubResponse,
    },
    modules: {
      websocket: { connect },
    },
  };
}
