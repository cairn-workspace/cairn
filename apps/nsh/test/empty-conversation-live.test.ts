import { expect, test } from "nsh/test";
import {
  activeView,
  bootstrapData,
  connectAndBootstrap,
  loadCurrentMessages,
  messages,
  messagesLoading,
  openingConversation,
  refreshBootstrapQuiet,
  selectView,
  signOutHost,
} from "../src/store/app-store";
import type { HostConfig } from "../src/api/types";

const HOST: HostConfig = {
  id: "h1",
  name: "test",
  url: "https://cairn.test",
  token: "t",
  source: "paired",
};

const BASE_BOOT = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
  projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
  todos: [],
  machines: [],
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function waitUntil(check: () => boolean, timeoutMs = 2000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`condition did not hold within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function withMockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  run: () => Promise<void>,
) {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return Promise.resolve(handler(url, init));
  }) as typeof fetch;
  try {
    await run();
  } finally {
    await signOutHost();
    globalThis.fetch = prevFetch;
  }
}

test("refreshing bootstrap loads the first message when the Coordinator thread appears", async () => {
  let created = false;
  await withMockFetch(
    (url) => {
      if (url.endsWith("/api/bootstrap")) {
        return jsonResponse({
          ...BASE_BOOT,
          chiefThreads: created ? [{ id: "coord-new", title: "Coordinator" }] : [],
          coordinatorChief: created ? { threadId: "coord-new", chief: {} } : null,
        });
      }
      if (url.includes("/api/conversations/coord-new/messages")) {
        return jsonResponse({
          messages: created
            ? [{ id: "m1", role: "user", content: "来自另一台设备的第一条消息", createdAt: 1 }]
            : [],
        });
      }
      if (url.includes("/api/oar/sessions")) return jsonResponse({ sessions: [] });
      return jsonResponse({});
    },
    async () => {
      selectView({ kind: "coordinator" });
      await connectAndBootstrap(HOST);
      expect(activeView().kind).toBe("coordinator");
      expect(bootstrapData()?.coordinatorChief).toBe(null);
      expect(messages().length).toBe(0);

      created = true;
      await refreshBootstrapQuiet();
      await waitUntil(() => messages().some((m) => m.id === "m1"));
      expect(messages()[0]?.content).toBe("来自另一台设备的第一条消息");
    },
  );
});

test("refreshing bootstrap loads the first message when an open project thread appears", async () => {
  let created = false;
  let ensureCalls = 0;
  await withMockFetch(
    (url) => {
      if (url.endsWith("/api/bootstrap")) {
        return jsonResponse({
          ...BASE_BOOT,
          chiefThreads: created ? [{ id: "proj-new", title: "cairn", projectId: "p1" }] : [],
          coordinatorChief: null,
        });
      }
      if (url.includes("/chief/channels/p1")) {
        ensureCalls += 1;
        return jsonResponse({ error: "unavailable" }, 503);
      }
      if (url.includes("/api/conversations/proj-new/messages")) {
        return jsonResponse({
          messages: created
            ? [{ id: "m2", role: "user", content: "项目第一条消息", createdAt: 2 }]
            : [],
        });
      }
      if (url.includes("/api/oar/sessions")) return jsonResponse({ sessions: [] });
      return jsonResponse({});
    },
    async () => {
      selectView({ kind: "project", projectId: "p1" });
      await connectAndBootstrap(HOST);
      expect(ensureCalls).toBeGreaterThan(0);
      expect(messages().length).toBe(0);

      created = true;
      await refreshBootstrapQuiet();
      await waitUntil(() => messages().some((m) => m.id === "m2"));
      expect(messages()[0]?.content).toBe("项目第一条消息");
    },
  );
});

test("a reload keeps the older messages already on screen, so nothing above the reader disappears", async () => {
  let newest = 40;
  await withMockFetch(
    (url) => {
      if (url.endsWith("/api/bootstrap")) {
        return jsonResponse({
          ...BASE_BOOT,
          chiefThreads: [{ id: "coord-long", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-long", chief: {} },
        });
      }
      if (url.includes("/api/conversations/coord-long/messages")) {
        return jsonResponse({
          messages: Array.from({ length: 40 }, (_, i) => newest - 39 + i).map((n) => ({
            id: `m${n}`,
            role: "user",
            content: `第 ${n} 条`,
            createdAt: n,
          })),
          nextCursor: newest > 40 ? `m${newest - 39}` : null,
        });
      }
      if (url.includes("/api/oar/sessions")) return jsonResponse({ sessions: [] });
      return jsonResponse({});
    },
    async () => {
      selectView({ kind: "coordinator" });
      await connectAndBootstrap(HOST);
      await waitUntil(() => messages().at(-1)?.id === "m40");

      newest = 42;
      await loadCurrentMessages();
      expect(messages().map((m) => m.id)).toEqual(Array.from({ length: 42 }, (_, i) => `m${i + 1}`));

      newest = 200;
      await loadCurrentMessages();
      expect(messages()[0]?.id).toBe("m161");
      expect(messages().length).toBe(40);
    },
  );
});

test("a conversation being opened is known to be opening until its messages are read", async () => {
  const boot = { ...BASE_BOOT, chiefThreads: [{ id: "coord-1" }, { id: "chief-p1", projectId: "p1" }] };
  const said = { id: "m1", role: "user", content: "把登录页改用通行密钥", createdAt: "2026-12-01T10:00:00Z" };
  await withMockFetch(
    (url) => jsonResponse(url.includes("/bootstrap") ? boot : url.includes("chief-p1/messages") ? { messages: [said] } : { messages: [], sessions: [] }),
    async () => {
      await connectAndBootstrap(HOST);
      await waitUntil(() => !openingConversation() && !messagesLoading());
      expect(messages()).toHaveLength(0);
      selectView({ kind: "project", projectId: "p1" });
      const looksEmpty: boolean[] = [];
      while (messages().length === 0) {
        looksEmpty.push(!openingConversation() && !messagesLoading());
        await Promise.resolve();
        if (looksEmpty.length % 50 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
      }
      expect(looksEmpty.filter(Boolean)).toHaveLength(0);
      expect(openingConversation()).toBe(false);
    },
  );
});
