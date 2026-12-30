import { expect, test } from "nsh/test";
import { fetchWorkspaceMessageFile } from "../../src/api/projects-and-conversations";
import { speakReply } from "../../src/api/voice";

test("raw POST API helpers send Origin matching host.url for local ambient same-origin proof", async () => {
  const seen: Array<{ url: string; headers: Headers }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), headers: new Headers(init?.headers) });
    return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  try {
    const host = { id: "local", name: "Local", url: "http://127.0.0.1:8787", token: "tok-test", source: "local-config" as const };
    await speakReply(host, "team-1", { text: "hello", provider: "gemini" }, () => {});
    await fetchWorkspaceMessageFile(host, "conv-1", "msg-1", "README.md");
    expect(seen.length).toBe(2);
    expect(seen[0]?.headers.get("origin")).toBe("http://127.0.0.1:8787");
    expect(seen[1]?.headers.get("origin")).toBe("http://127.0.0.1:8787");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
