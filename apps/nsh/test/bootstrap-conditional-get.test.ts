import { expect, test } from "nsh/test";
import { fetchBootstrapIfChanged } from "../src/api/http";
import type { HostConfig } from "../src/api/types";

const host: HostConfig = {
  id: "h1",
  name: "cairn.test",
  url: "https://cairn.test",
  token: "token",
  source: "manual",
};

type Answer = { status: number; etag?: string; body?: unknown };

function withFetch(answer: (ifNoneMatch: string | null) => Answer) {
  const previous = globalThis.fetch;
  const sent: (string | null)[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const ifNoneMatch = headers["If-None-Match"] ?? null;
    sent.push(ifNoneMatch);
    const got = answer(ifNoneMatch);
    return {
      status: got.status,
      ok: got.status >= 200 && got.status < 300,
      headers: {
        get: (name: string) => (name.toLowerCase() === "etag" ? (got.etag ?? null) : null),
      },
      text: async () => (typeof got.body === "string" ? got.body : JSON.stringify(got.body ?? "")),
      json: async () => got.body,
    } as unknown as Response;
  }) as typeof fetch;
  return {
    sent,
    restore: () => {
      globalThis.fetch = previous;
    },
  };
}

test("an unchanged snapshot answers 304 and keeps the tag it was asked with", async () => {
  const stub = withFetch(() => ({ status: 304 }));
  try {
    const snapshot = await fetchBootstrapIfChanged(host, 'W/"first"');
    expect(snapshot.status).toBe("unchanged");
    expect(snapshot.etag).toBe('W/"first"');
    expect(stub.sent).toEqual(['W/"first"']);
  } finally {
    stub.restore();
  }
});

test("a changed snapshot brings the payload and the server's new tag", async () => {
  const stub = withFetch(() => ({
    status: 200,
    etag: 'W/"second"',
    body: { teamId: "team-1", projects: [], todos: [], machines: [], chiefThreads: {} },
  }));
  try {
    const snapshot = await fetchBootstrapIfChanged(host, 'W/"first"');
    if (snapshot.status !== "changed") throw new Error("expected a changed snapshot");
    expect(snapshot.data.teamId).toBe("team-1");
    expect(snapshot.etag).toBe('W/"second"');
    expect(stub.sent).toEqual(['W/"first"']);
  } finally {
    stub.restore();
  }
});

test("the first load asks for everything and never takes a 304 as an answer", async () => {
  const stub = withFetch(() => ({ status: 304 }));
  try {
    let failed = false;
    try {
      await fetchBootstrapIfChanged(host, null);
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    expect(stub.sent).toEqual([null]);
  } finally {
    stub.restore();
  }
});
