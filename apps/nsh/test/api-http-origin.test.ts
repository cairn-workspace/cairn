import { expect, test } from "nsh/test";
import { cairnFetch } from "../src/api/http";
import type { HostConfig } from "../src/api/types";

const HOST: HostConfig = {
  id: "h1",
  name: "Local",
  url: "http://127.0.0.1:4310/",
  token: "tok-123",
  source: "this-computer",
};

test("cairnFetch sends Origin header on write methods and omits it on GET", async () => {
  const seen: { method: string; origin: string | undefined }[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seen.push({ method: String(init?.method ?? "GET"), origin: headers.Origin });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  try {
    await cairnFetch(HOST, "/api/health");
    await cairnFetch(HOST, "/api/actions/proposals/p1/answer", { method: "POST", body: { a: 1 } });
    await cairnFetch(HOST, "/api/todos/t1", { method: "PATCH", body: { title: "x" } });
    await cairnFetch(HOST, "/api/todos/t1", { method: "PUT", body: { title: "y" } });
    await cairnFetch(HOST, "/api/todos/t1", { method: "DELETE" });
  } finally {
    globalThis.fetch = origFetch;
  }

  expect(seen).toEqual([
    { method: "GET", origin: undefined },
    { method: "POST", origin: "http://127.0.0.1:4310" },
    { method: "PATCH", origin: "http://127.0.0.1:4310" },
    { method: "PUT", origin: "http://127.0.0.1:4310" },
    { method: "DELETE", origin: "http://127.0.0.1:4310" },
  ]);
});
