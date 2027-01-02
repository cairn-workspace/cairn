import { expect, test } from "nsh/test";
import { versionNumber } from "../../src/lib/format";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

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

const HTML_PAGE = `<!doctype html><html><body style="font-family:-apple-system,sans-serif;padding:24px;color:#111827"><h2>Quarterly Summary</h2><p>Revenue rose 24% YoY with strong retention.</p><table border="1" cellpadding="6" style="border-collapse:collapse"><tr><th>Segment</th><th>Growth</th></tr><tr><td>Teams</td><td>+31%</td></tr><tr><td>Solo</td><td>+18%</td></tr></table></body></html>`;

test("strips CLI prefixes from runtime version labels", () => {
  expect(versionNumber("claude 2.1.48 (Claude Code)")).toBe("2.1.48");
  expect(versionNumber("codex-cli 0.44.0")).toBe("0.44.0");
  expect(versionNumber("1.9.3-beta.1")).toBe("1.9.3-beta.1");
  expect(versionNumber(null)).toBe("");
  expect(versionNumber("no-version")).toBe("");
});

test("renders dark-mode web artifact, dark-mode thumbnail, and trimmed CLI version in Devices", async () => {
  const machines = [
    {
      id: "m-mac",
      name: "Studio Mac",
      online: true,
      capabilities: {
        osPlatform: "darwin",
        arch: "arm64",
        runtimes: [
          { runtime: "claude", installState: "available", version: "claude 2.1.48 (Claude Code)", authState: "logged_in" },
          { runtime: "codex", installState: "available", version: "codex-cli 0.44.0", authState: "logged_in" },
        ],
        accounts: {},
      },
    },
  ];
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "dark",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "dark" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [],
          todos: [],
          machines,
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            {
              id: "m1",
              role: "assistant",
              content: "这是本季度的汇总报告：\n\n![quarterly.html](attachment:t/quarterly.html)",
              createdAt: "2026-12-25T06:00:00.000Z",
            },
          ],
        },
      },
      "GET *api/threads/*/design": {
        status: 200,
        body: {
          pages: [
            { fileName: "quarterly.html", kind: "page", current: { id: "v1", attachmentId: "a1", seq: 1 } },
          ],
        },
      },
      "GET *api/attachments/*": {
        status: 200,
        headers: { "content-type": "text/html" },
        body: HTML_PAGE,
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/machines*": { status: 200, body: { machines } },
    },
  });

  await app.waitFor("page-block-quarterly");
  await new Promise((r) => setTimeout(r, 700));
  await maybeShoot(app, "pr1-dark-mode-artifacts");

  await app.keyboard.press("alt+shift+mod+o");
  await app.waitFor("artifact-v1");
  await new Promise((r) => setTimeout(r, 900));
  await maybeShoot(app, "pr1-dark-thumbnail");

  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-machines");
  await app.press("settings-nav-machines");
  await app.waitFor("inspect-m-mac");
  await app.press("inspect-m-mac");
  await app.waitFor("machine-detail-m-mac");
  expect(app.texts().join(" ")).toContain("2.1.48");
  expect(app.texts().join(" ")).not.toContain("(Claude Code)");
  await new Promise((r) => setTimeout(r, 400));
  await maybeShoot(app, "pr1-devices-version");
});
