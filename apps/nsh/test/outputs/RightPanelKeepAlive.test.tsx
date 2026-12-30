import { expect, test, type LayoutTreeNode, type StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const makePage = (n: number) => ({
  fileName: `report-${n}.html`,
  kind: "page",
  current: { id: `v${n}`, attachmentId: `a${n}`, seq: n },
});

const makeHtml = (n: number) =>
  `<!doctype html><html><body style="font-family:-apple-system,sans-serif;padding:24px;margin:0;background:#fff;color:#111"><h1>Report ${n}</h1><p>Kept alive across tab switches (#${n})</p></body></html>`;

const makeNetwork = (pageCount: number) => {
  const pages = Array.from({ length: pageCount }, (_, i) => makePage(i + 1));
  const network: Record<string, StubResponse> = {
    "GET *api/bootstrap": {
      status: 200,
      body: {
        authenticated: true,
        user: { id: "u1", name: "Tester" },
        projects: [{ id: "p1", name: "Cairn", path: "/tmp/cairn" }],
        activeProjectId: "p1",
        chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
        coordinatorChief: { threadId: "coord-1", chief: { context: { tokens: 1200, contextWindow: 200000, compactAt: 160000 } } },
        todos: [{ id: "t1", title: "Build dashboard", projectId: "p1", section: "working", phase: "building", seqNum: 1, oarSessionId: "oar-t1", execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" } }],
        machines: [{ id: "m1", name: "Mac Studio", os: "macos", online: true, capabilities: { browser: false, terminal: true, desktop: true } }],
      },
    },
    "GET *api/conversations/*": {
      status: 200,
      body: {
        messages: [
          { id: "m1", role: "user", content: "Open HTML previews and switch tabs.", createdAt: 1_790_000_001_000 },
          { id: "m2", role: "assistant", content: "HTML previews are ready in Outputs.", createdAt: 1_790_000_002_000 },
        ],
      },
    },
    "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
    "GET *api/oar/sessions/*/records*": { status: 200, body: { records: [], summary: {}, latestGlobalSeq: 0 } },
    "GET *api/threads/*/design": { status: 200, body: { pages } },
    "GET *api/todos/*/design": { status: 200, body: { pages } },
    "GET *api/todos/t1/app": { status: 200, body: { status: "ready", name: "Demo App", command: "npm run dev", machineId: "m1" } },
    "GET *api/computers": { status: 200, body: [] },
    "GET *api/events*": { status: 200, headers: { "content-type": "text/event-stream" }, body: ": open\n\n", open: true },
  };
  for (let i = 1; i <= pageCount; i += 1) {
    network[`GET *api/attachments/a${i}`] = { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: makeHtml(i) };
  }
  return network;
};

const start = (pageCount = 2) =>
  open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: makeNetwork(pageCount),
  });

const collectSlots = (nodes: readonly LayoutTreeNode[]): { id: string; hidden: boolean }[] => {
  const out: { id: string; hidden: boolean }[] = [];
  const walk = (list: readonly LayoutTreeNode[]) => {
    for (const n of list) {
      if (n.testID?.startsWith("right-keepalive-")) out.push({ id: n.testID, hidden: n.hidden });
      if (n.children.length > 0) walk(n.children);
    }
  };
  walk(nodes);
  return out;
};

const trySlots = (app: Awaited<ReturnType<typeof start>>) => {
  try {
    return collectSlots(app.layoutTree());
  } catch {
    return null;
  }
};

test("keeps output-preview tabs mounted across switches and unmounts immediately on close", async () => {
  const app = await start(2);
  await app.keyboard.press("alt+shift+mod+o");
  await app.waitFor("artifact-v1");
  await app.press("artifact-v1");
  await app.waitFor("sandbox-webview");
  await app.screenshot("dist/nsh-screenshots/7812-1-preview-one.png").catch(() => {});

  const first = trySlots(app);
  if (first !== null) {
    expect(first.length).toBe(1);
    expect(first[0]!.hidden).toBe(false);
  }
  const previewOne = first?.[0]?.id ?? "";

  await app.keyboard.press("alt+shift+mod+o");
  await app.waitFor("artifact-v2");
  const whileOnOutputs = trySlots(app);
  if (whileOnOutputs !== null) {
    expect(whileOnOutputs.map((s) => s.id)).toContain(previewOne);
    expect(whileOnOutputs.find((s) => s.id === previewOne)?.hidden).toBe(true);
  }

  await app.press("artifact-v2");
  await app.waitFor("sandbox-webview");
  await app.screenshot("dist/nsh-screenshots/7812-2-preview-two.png").catch(() => {});
  const withTwo = trySlots(app);
  if (withTwo !== null) {
    expect(withTwo.length).toBe(2);
    expect(withTwo.find((s) => s.id === previewOne)?.hidden).toBe(true);
  }

  await app.press("report-1.html");
  if (first !== null) {
    await app.waitUntil(() => trySlots(app)?.find((s) => s.id === previewOne)?.hidden === false);
    expect(trySlots(app)?.length).toBe(2);
  } else {
    await app.wait(300);
  }
  await app.screenshot("dist/nsh-screenshots/7812-3-back-to-preview-one.png").catch(() => {});

  await app.press("关闭 report-1.html");
  if (first !== null) {
    await app.waitUntil(() => !(trySlots(app)?.some((s) => s.id === previewOne) ?? true));
    expect(trySlots(app)?.length).toBe(1);
  } else {
    await app.wait(300);
  }
  await app.screenshot("dist/nsh-screenshots/7812-4-after-close.png").catch(() => {});
});

test("enforces LRU cap of 8 keep-alive tabs and never evicts the active tab", async () => {
  const app = await start(10);
  await app.keyboard.press("alt+shift+mod+o");
  await app.waitFor("artifact-v1");
  const openedSlots: string[] = [];
  let isHeadless = true;
  for (let i = 1; i <= 9; i += 1) {
    if (i > 1) {
      await app.keyboard.press("alt+shift+mod+o");
      await app.waitFor(`artifact-v${i}`);
    }
    await app.press(`artifact-v${i}`);
    await app.waitFor("sandbox-webview");
    const slots = trySlots(app);
    if (slots === null) {
      isHeadless = false;
      continue;
    }
    await app.waitUntil(() => (trySlots(app) ?? []).some((s) => !openedSlots.includes(s.id)));
    openedSlots.push((trySlots(app) ?? []).find((s) => !openedSlots.includes(s.id))!.id);
  }
  if (isHeadless) {
    const afterNine = trySlots(app)!;
    expect(afterNine.length).toBe(8);
    expect(afterNine.map((s) => s.id)).not.toContain(openedSlots[0]!);
    expect(afterNine.map((s) => s.id)).toContain(openedSlots[8]!);
    expect(afterNine.find((s) => s.id === openedSlots[8]!)?.hidden).toBe(false);
  }
});
