import { expect, test } from "nsh/test";
import { fetchBootstrapIfChanged, fetchTodoDetail } from "../src/api/http";
import type { CairnTodo, HostConfig } from "../src/api/types";
import { detailOf, withTodoDetail } from "../src/lib/todo-detail";

const host: HostConfig = { id: "h1", name: "cairn.test", url: "https://cairn.test", token: "token", source: "manual" };

type Answer = { status: number; etag?: string; body?: unknown };

function withFetch(answer: (url: string, ifNoneMatch: string | null) => Answer) {
  const previous = globalThis.fetch;
  const asked: { url: string; ifNoneMatch: string | null; auth: string | null; mode: string | null }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const ifNoneMatch = headers["If-None-Match"] ?? null;
    asked.push({ url, ifNoneMatch, auth: headers["Authorization"] ?? null, mode: headers["X-Cairn-Bootstrap-Mode"] ?? null });
    const got = answer(url, ifNoneMatch);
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
    asked,
    restore: () => {
      globalThis.fetch = previous;
    },
  };
}

test("the snapshot ask carries the skeleton mode in a header", async () => {
  const stub = withFetch(() => ({ status: 200, etag: 'W/"one"', body: { teamId: "team-1", projects: [], todos: [], machines: [], chiefThreads: {} } }));
  try {
    await fetchBootstrapIfChanged(host, null);
    expect(stub.asked[0]?.url).toBe("https://cairn.test/api/bootstrap");
    expect(stub.asked[0]?.mode).toBe("skeleton");
  } finally {
    stub.restore();
  }
});

test("a task detail ask goes to that one task", async () => {
  const stub = withFetch(() => ({ status: 200, body: { id: "todo-1", title: "t", spec: "正文", v: 4 } }));
  try {
    const record = await fetchTodoDetail(host, "todo-1");
    expect(stub.asked[0]?.url).toBe("https://cairn.test/api/todos/todo-1");
    expect(stub.asked[0]?.auth).toBe("Bearer token");
    expect(record.spec).toBe("正文");
  } finally {
    stub.restore();
  }
});

test("a detail of the same version fills the trimmed spec", () => {
  const todo: CairnTodo = { id: "todo-1", title: "t", spec: "", v: 4 };
  const detail = detailOf({ id: "todo-1", title: "t", spec: "正文", v: 4 });
  if (detail === null) throw new Error("expected a detail");
  const filled = withTodoDetail(todo, detail);
  expect(filled.spec).toBe("正文");
  expect(filled.title).toBe("t");
  expect(withTodoDetail(todo, detail)).toBe(filled);
});

test("a detail of another version is left out", () => {
  const todo: CairnTodo = { id: "todo-1", title: "t", spec: "", v: 5 };
  const stale = detailOf({ id: "todo-1", title: "t", spec: "旧正文", v: 4 });
  if (stale === null) throw new Error("expected a detail");
  expect(withTodoDetail(todo, stale)).toBe(todo);
  expect(withTodoDetail(todo, undefined)).toBe(todo);
});

test("a record without a version is not a detail", () => {
  expect(detailOf({ id: "todo-1", title: "t", spec: "正文" })).toBe(null);
});
