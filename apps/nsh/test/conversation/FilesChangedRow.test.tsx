import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { createFakeTeamWs } from "../fake-team-ws";
import { open } from "../open-app";

const T0 = Date.parse("2026-12-30T04:00:00.000Z");

const rec = (
  globalSeq: number,
  atOffsetMs: number,
  kind: string,
  payload: Record<string, unknown>,
) => ({
  sessionId: "oar-files-1",
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: T0 + atOffsetMs,
  kind,
  payload,
});

test("FilesChangedCard defaults collapsed, smoothly expands files and diffs, degrades zero-diff rows to non-interactive, and omits TurnOutputsCard", async () => {
  const bootstrap = {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", email: "alex@cairn.test", locale: "zh" },
    projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
    todos: [
      {
        id: "t-files",
        title: "文件变更行交互验证",
        projectId: "p1",
        section: "done",
        phase: "done",
        seqNum: 7,
        sourceRef: "chief:coord-1",
        oarSessionId: "oar-files-1",
      },
    ],
    machines: [],
    chiefThreads: [{ id: "coord-1", projectId: null, title: "Coordinator" }],
    coordinatorChief: { threadId: "coord-1", chief: {} },
  };

  const oarNetwork = {
    "GET *api/oar/sessions/oar-files-1/records*": {
      status: 200,
      body: {
        records: [
          rec(1, 0, "user", { control: "prompt", text: "精简文件变更摘要并核对 diff 展开。" }),
          rec(2, 1000, "tool", {
            callId: "e1",
            tool: "edit_file",
            stage: "ended",
            result: "ok",
            input: {
              path: "apps/nsh/src/features/conversation/WorkTrace.tsx",
              old_string: "reveal={false}",
              new_string: "reveal={disclosure().reveal}",
            },
            output: "ok",
          }),
          rec(3, 1800, "tool", {
            callId: "e2",
            tool: "edit_file",
            stage: "ended",
            result: "ok",
            input: {
              path: "docs/notes.md",
            },
            output: "ok",
          }),
          rec(4, 2400, "tool", {
            callId: "a1",
            tool: "attach_file",
            stage: "ended",
            result: "ok",
            input: { path: "outputs/report.html" },
            output: "attached",
          }),
          rec(5, 3000, "assistant", { text: "已完成精简并移除冗余产物卡片。" }),
          rec(6, 3100, "lifecycle", { event: "turn_ended" }),
        ],
        summary: {},
        latestGlobalSeq: 6,
      },
    },
    "GET *api/oar/sessions/oar-files-1/events*": {
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: ": open\n\n",
      parts: [],
      open: true,
    },
  };

  const ws = createFakeTeamWs(oarNetwork);
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.LANGUAGE]: "zh-CN",
      [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({
        cacheKey: "https://cairn.test",
        hostUrl: "https://cairn.test",
        data: bootstrap,
      }),
      [STORAGE_KEYS.ACTIVE_VIEW]: JSON.stringify({
        cacheKey: "https://cairn.test",
        view: { kind: "worker", todoId: "t-files", projectId: "p1" },
      }),
    },
    network: {
      ...ws.network,
      "GET *api/bootstrap": { status: 200, body: bootstrap },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      ...oarNetwork,
    },
  });

  // 1. Default collapsed single-line trigger, TurnOutputsCard completely absent
  await app.waitFor("files-changed-trigger");
  expect(app.shows("turn-outputs-card")).toBe(false);
  expect(app.shows("files-changed-row-WorkTrace.tsx")).toBe(false);
  expect(app.texts().some((line) => line.includes("修改了 2 个文件"))).toBe(true);

  // 2. Press trigger -> smoothly expands clean file list
  await app.press("files-changed-trigger");
  await app.waitFor("files-changed-row-WorkTrace.tsx");
  await app.waitFor("files-changed-row-notes.md");

  // 3. Row with diffLines shows chevron and expands monospace diff
  expect(app.shows("files-changed-row-chevron-WorkTrace.tsx")).toBe(true);
  expect(app.shows("files-changed-diff-WorkTrace.tsx")).toBe(false);
  await app.press("files-changed-row-WorkTrace.tsx");
  await app.waitFor("files-changed-diff-WorkTrace.tsx");
  expect(app.texts().join("\n")).toContain("+ reveal={disclosure().reveal}");

  // 4. Row without diffLines degrades to non-interactive plain text (no chevron, no diff)
  expect(app.shows("files-changed-row-chevron-notes.md")).toBe(false);
  expect(app.shows("files-changed-diff-notes.md")).toBe(false);

  // 5. Collapse back cleanly
  await app.press("files-changed-trigger");
  await app.waitUntil(() => !app.shows("files-changed-diff-WorkTrace.tsx"));
});
