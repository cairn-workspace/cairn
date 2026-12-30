import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import { setLocale } from "../../src/i18n";
import { open } from "../open-app";

const page: StubResponse = { status: 200, body: { records: [], summary: {}, latestGlobalSeq: 0 } };
const sse: StubResponse = {
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
};

type Route = StubResponse | ((req: StubRequest) => StubResponse);

async function captureShot(app: { screenshot: (path: string) => Promise<unknown> }, name: string) {
  try {
    await app.screenshot(`dist/nsh-screenshots/${name}.png`);
  } catch {
  }
}

function buildScenario(opts: { colorScheme: "light" | "dark"; locale: "zh" | "en" }) {
  const deletedIds: string[] = [];
  const memId = "mem_prefs_pnpm_1";
  const messages = [
    {
      id: "m-user",
      role: "user",
      content:
        opts.locale === "zh"
          ? "以后默认用 pnpm，回复保持简洁。"
          : "Use pnpm by default and keep replies concise.",
      createdAt: 1_760_000_000_000,
    },
    {
      id: "m-mem",
      role: "assistant",
      content: {
        kind: "toolcall",
        call: {
          id: "call-mem-1",
          name: "memory_write",
          arguments: {
            op: "create_file",
            path: "memory/preferences.md",
            text:
              opts.locale === "zh"
                ? "默认使用 pnpm，回复保持简洁。"
                : "Use pnpm by default and keep replies concise.",
          },
          result: {
            memoryId: memId,
            path: "memory/preferences.md",
            version: "v1",
            changed: true,
          },
          startedAt: 1_760_000_000_500,
          endedAt: 1_760_000_000_900,
        },
      },
      createdAt: 1_760_000_000_900,
    },
    {
      id: "m-reply",
      role: "assistant",
      content:
        opts.locale === "zh"
          ? "好的，以后默认用 pnpm，回复尽量简洁。"
          : "Got it — I'll use pnpm by default and keep replies concise.",
      createdAt: 1_760_000_001_200,
    },
  ];

  const network: Record<string, Route> = {
    "POST *api/teams/*/presence": { status: 200, body: { ok: true, accepted: true } },
    "DELETE *api/teams/*/memories/*": (req) => {
      const part = req.url.split("/").pop() ?? "";
      deletedIds.push(decodeURIComponent(part.split("?")[0] ?? ""));
      return { status: 200, body: { ok: true } };
    },
    "GET *api/teams/*/memories": () => ({
      status: 200,
      body: {
        memories: deletedIds.includes(memId)
          ? []
          : [{ id: memId, path: "memory/preferences.md", title: "preferences.md" }],
      },
    }),
    "GET *api/bootstrap": {
      status: 200,
      body: {
        teamId: "team-demo",
        user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: opts.locale },
        projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "Projects", baseBranch: "main" }],
        todos: [],
        machines: [],
        chiefThreads: [{ id: "coord-1", title: "Coordinator", activeRun: null }],
        coordinatorChief: { threadId: "coord-1", chief: {} },
      },
    },
    "GET *api/conversations/*": {
      status: 200,
      body: { messages, activeRun: null },
    },
    "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
    "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
    "GET *api/oar/sessions/*/records*": page,
    "GET *api/oar/sessions/*/events*": sse,
  };

  return {
    deletedIds,
    memId,
    open: () =>
      open("../../App.tsx", {
        platform: "macos",
        colorScheme: opts.colorScheme,
        localeSettings: { languages: [opts.locale === "en" ? "en-US" : "zh-CN"] },
        width: 1280,
        height: 920,
        network,
      }),
  };
}

test("renders Remembered row with inline Undo in Chinese light mode and deletes memory on click", async () => {
  setLocale("zh-CN");
  const scenario = buildScenario({ colorScheme: "light", locale: "zh" });
  const app = await scenario.open();
  await app.waitFor("work-remembered-row");
  expect(app.shows("work-remembered-label")).toBe(true);
  expect(app.shows("work-remembered-undo")).toBe(true);
  expect(app.texts()).toContain("记住了");
  expect(app.texts()).toContain("撤销");
  await captureShot(app, "01-remembered-light-before");

  await app.press("work-remembered-undo");
  await app.waitFor("work-remembered-undone");
  expect(scenario.deletedIds).toEqual([scenario.memId]);
  expect(app.texts()).toContain("已撤销");
  expect(app.shows("work-remembered-undo")).toBe(false);
  await captureShot(app, "02-remembered-light-after-undo");
});

test("renders Remembered row with inline Undo in English dark mode", async () => {
  setLocale("en-US");
  const scenario = buildScenario({ colorScheme: "dark", locale: "en" });
  const app = await scenario.open();
  await app.waitFor("work-remembered-row");
  expect(app.shows("work-remembered-label")).toBe(true);
  expect(app.shows("work-remembered-undo")).toBe(true);
  expect(app.texts()).toContain("Remembered");
  expect(app.texts()).toContain("Undo");
  await captureShot(app, "03-remembered-dark-en-before");

  await app.press("work-remembered-undo");
  await app.waitFor("work-remembered-undone");
  expect(scenario.deletedIds).toEqual([scenario.memId]);
  expect(app.texts()).toContain("Undone");
  expect(app.shows("work-remembered-undo")).toBe(false);
  await captureShot(app, "04-remembered-dark-en-after-undo");
});

test("shows inline error when undo fails and recovers on retry", async () => {
  setLocale("en-US");
  let deleteAttempts = 0;
  const scenario = buildScenario({ colorScheme: "light", locale: "en" });
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 920,
    network: {
      "POST *api/teams/*/presence": { status: 200, body: { ok: true, accepted: true } },
      "DELETE *api/teams/*/memories/*": () => {
        deleteAttempts += 1;
        if (deleteAttempts === 1) return { status: 500, body: { error: "db locked" } };
        return { status: 200, body: { ok: true } };
      },
      "GET *api/teams/*/memories": () => ({
        status: 200,
        body: {
          memories: deleteAttempts >= 2 ? [] : [{ id: scenario.memId, path: "memory/preferences.md", title: "preferences.md" }],
        },
      }),
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "en" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "Projects", baseBranch: "main" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator", activeRun: null }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            {
              id: "m-mem",
              role: "assistant",
              content: {
                kind: "toolcall",
                call: {
                  id: "call-mem-1",
                  name: "memory_write",
                  arguments: { op: "create_file", path: "memory/preferences.md", text: "Use pnpm." },
                  result: { memoryId: scenario.memId, path: "memory/preferences.md", version: "v1", changed: true },
                  startedAt: 1_760_000_000_500,
                  endedAt: 1_760_000_000_900,
                },
              },
              createdAt: 1_760_000_000_900,
            },
          ],
          activeRun: null,
        },
      },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/*/records*": page,
      "GET *api/oar/sessions/*/events*": sse,
    },
  });

  await app.waitFor("work-remembered-undo");
  await app.press("work-remembered-undo");
  await app.waitFor("work-remembered-error");
  expect(deleteAttempts).toBe(1);
  expect(app.shows("work-remembered-undo")).toBe(true);

  await app.press("work-remembered-error-dismiss");
  await app.waitUntil(() => app.count("work-remembered-error") === 0);

  await app.press("work-remembered-undo");
  await app.waitFor("work-remembered-undone");
  expect(deleteAttempts).toBe(2);
});
