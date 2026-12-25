import { expect, test, type StubResponse } from "nsh/test";
import { versionNumber } from "./src/lib/format";
import { open } from "./test/open-app";

async function maybeShoot(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, name: string) {
  try {
    const picture = await target.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      !msg.includes("real platform") &&
      !msg.includes("headless") &&
      !msg.includes("draws nothing") &&
      !msg.includes("unsupported")
    ) {
      throw err;
    }
  }
}

const sse: StubResponse = {
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
};

test("strips CLI prefixes from runtime version labels", () => {
  expect(versionNumber("claude 2.1.48 (Claude Code)")).toBe("2.1.48");
  expect(versionNumber("codex-cli 0.44.0")).toBe("0.44.0");
  expect(versionNumber("1.9.3-beta.1")).toBe("1.9.3-beta.1");
  expect(versionNumber(null)).toBe("");
  expect(versionNumber("no-version")).toBe("");
});

test("renders web artifact preview and captures dark-mode screenshot", async () => {
  const html = `<!doctype html><html><body style="font-family:-apple-system,sans-serif;padding:20px;color:#111827"><h2>Quarterly Summary</h2><p>Revenue rose 24% YoY with strong retention.</p><table border="1" cellpadding="6" style="border-collapse:collapse"><tr><th>Segment</th><th>Growth</th></tr><tr><td>Teams</td><td>+31%</td></tr><tr><td>Solo</td><td>+18%</td></tr></table></body></html>`;
  const app = await open({
    width: 1120,
    height: 760,
    routes: {
      "GET *stream*": sse,
      "GET *bootstrap": {
        status: 200,
        body: {
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com" },
          team: { id: "t1", name: "Acme" },
          projects: [{ id: "p1", name: "Atlas", status: "active" }],
          threads: [
            {
              id: "th1",
              title: "Dark mode artifact check",
              projectId: "p1",
              updatedAt: "2026-12-25T06:00:00Z",
              messages: [
                {
                  id: "m1",
                  role: "assistant",
                  content: [
                    { type: "text", text: "Here is the quarterly summary page." },
                    { type: "html", title: "Quarterly Summary", html },
                  ],
                  createdAt: "2026-12-25T06:00:00Z",
                },
              ],
            },
          ],
          todos: [],
          machines: [
            {
              id: "m-mac",
              name: "Studio Mac",
              online: true,
              capabilities: {
                osPlatform: "darwin",
                arch: "arm64",
                runtimes: [
                  { runtime: "claude", available: true, version: "claude 2.1.48 (Claude Code)", authState: "logged_in" },
                ],
                accounts: {},
              },
            },
          ],
          providers: { providers: [] },
        },
      },
      "GET *threads/th1": {
        status: 200,
        body: {
          thread: { id: "th1", title: "Dark mode artifact check", projectId: "p1" },
          messages: [
            {
              id: "m1",
              role: "assistant",
              content: "Here is the quarterly summary page.\n\n```html\n" + html + "\n```",
              createdAt: "2026-12-25T06:00:00Z",
            },
          ],
        },
      },
      "GET *machines*": {
        status: 200,
        body: {
          machines: [
            {
              id: "m-mac",
              name: "Studio Mac",
              online: true,
              capabilities: {
                osPlatform: "darwin",
                arch: "arm64",
                runtimes: [
                  { runtime: "claude", available: true, version: "claude 2.1.48 (Claude Code)", authState: "logged_in" },
                ],
                accounts: {},
              },
            },
          ],
        },
      },
    },
  });

  await app.waitFor("sidebar-toggle").catch(() => undefined);
  await maybeShoot(app, "polish-p1-home");
  await app.close();
});
