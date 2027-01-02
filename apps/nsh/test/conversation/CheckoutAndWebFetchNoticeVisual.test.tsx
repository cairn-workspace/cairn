import { type StubResponse, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";

const T0 = 1_798_875_000_000;

const sse = (): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
});

const rec = (
  sessionId: string,
  globalSeq: number,
  kind: string,
  payload: Record<string, unknown>,
  runEpoch = 1,
  at = T0 + globalSeq * 1_000,
) => ({
  sessionId,
  runEpoch,
  oarSeq: globalSeq,
  globalSeq,
  at,
  kind,
  payload,
});

test("real visual: reused workspace checkout hidden without changing existing WorkTrace UI", async () => {
  const sid = "oar-wf-demo";
  const records = [
    rec(
      sid,
      1,
      "tool",
      {
        type: "workspace_checkout",
        name: "workspace_checkout",
        title: "Workspace checkout",
        stage: "ended",
        result: "ok",
        output: {
          branch: "cairn/task-demo-check",
          baseBranch: "main",
          cwd: "/Users/alex/workspaces/task-demo-check",
          status: "ok",
          reason: null,
          reused: true,
        },
        text: "Workspace checkout: branch=cairn/task-demo-check base=main reused=true",
      },
      2,
    ),
    rec(sid, 2, "user", { text: "继续排查 Browser MCP 和外部文档", origin: "owner" }, 2),
    rec(
      sid,
      3,
      "tool",
      {
        callId: "wf-fakeip",
        tool: "mcp__cairn_worker__web_fetch",
        stage: "ended",
        isError: true,
        result: "failed",
        input: { url: "https://raw.githubusercontent.com/microsoft/playwright-mcp/main/README.md" },
        output:
          'host tool request failed (403): {"error":"[fake_ip_without_proxy] raw.githubusercontent.com resolved to proxy Fake-IP (198.18.0.241) without HTTP_PROXY/HTTPS_PROXY configured"}',
      },
      2,
    ),
    rec(
      sid,
      4,
      "tool",
      {
        callId: "wf-private",
        tool: "mcp__cairn_worker__web_fetch",
        stage: "ended",
        isError: true,
        result: "failed",
        input: { url: "http://192.168.1.1/admin" },
        output:
          'host tool request failed (403): {"error":"[private_host] Blocked private or loopback IP: 192.168.1.1"}',
      },
      2,
    ),
    rec(
      sid,
      5,
      "tool",
      {
        callId: "wf-origin403",
        tool: "mcp__cairn_worker__web_fetch",
        stage: "ended",
        result: "ok",
        input: { url: "https://docs.example.com/protected-guide" },
        output: JSON.stringify({
          url: "https://docs.example.com/protected-guide",
          finalUrl: "https://docs.example.com/protected-guide",
          status: 403,
          contentType: "text/html",
          title: "Access Denied",
          content: "Just a moment...",
          truncated: false,
        }),
      },
      2,
    ),
    rec(sid, 6, "assistant", { text: "已完成三个链接的读取与状态排查。" }, 2),
    rec(sid, 7, "lifecycle", { event: "turn_ended" }, 2),
  ];

  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
          todos: [
            {
              id: "t-wf",
              title: "排查网页读取 403 与目录复用",
              projectId: "p1",
              section: "working",
              phase: "sleeping",
              sourceRef: "chief:chief-1",
              oarSessionId: sid,
            },
          ],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null, title: "Coordinator" }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-wf-demo/records*": {
        status: 200,
        body: { records, summary: {}, latestGlobalSeq: 7 },
      },
      "GET *api/oar/sessions/oar-wf-demo/events*": sse(),
    },
  });

  await app.waitFor("worker-row-t-wf");
  await app.press("worker-row-t-wf");
  await app.waitFor("已完成三个链接的读取与状态排查。");
  await app.press("trace-turn");
  await app.wait(250);
  await captureStep(app, "01-turn-expanded");
  if (app.shows("work-tool-row >> nth=0")) {
    await app.press("work-tool-row >> nth=0");
    await app.wait(250);
    await captureStep(app, "02-fakeip-expanded");
  }
  if (app.shows("work-tool-row >> nth=1")) {
    await app.press("work-tool-row >> nth=1");
    await app.wait(250);
  }
  if (app.shows("work-tool-row >> nth=2")) {
    await app.press("work-tool-row >> nth=2");
    await app.wait(250);
    await captureStep(app, "03-all-expanded");
  }
});
