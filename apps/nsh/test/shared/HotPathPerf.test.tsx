import { LayoutAnimation, Storage } from "nsh";
import { expect, test } from "nsh/test";
import type { CairnBootstrap, CairnContextUsage, CairnTodo } from "../../src/api/types";
import { oarEntryGroupState, type OarGroupableEntry } from "../../src/lib/message-grouping";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import {
  activeRightTabId,
  bootstrapData,
  foldedCoordinator,
  foldedProjects,
  liveStreamText,
  rightOpen,
  rightTabs,
  showWorkspace,
  sidebarOpen,
} from "../../src/store/app-store";
import { open } from "../open-app";

const HOST_URL = "https://cairn.test";
const BASE_AT = 1_760_000_000_000;

type PerfContextUsage = CairnContextUsage & { resumeExpiresInMs?: number };
type PerfBootstrap = Omit<CairnBootstrap, "chief" | "coordinatorChief"> & {
  chief?: { context?: PerfContextUsage | null } | null;
  coordinatorChief?: {
    threadId: string;
    chief?: {
      conversationId?: string;
      context?: PerfContextUsage | null;
      chief?: { id?: string; tz?: string | null } | null;
      conversationModel?: CairnBootstrap["coordinatorChief"] extends { chief?: { conversationModel?: infer M } | null } | null | undefined ? M : never;
    } | null;
  } | null;
};

function makeBootstrap(todos: CairnTodo[], extra: Partial<PerfBootstrap> = {}): CairnBootstrap {
  return {
    teamId: "team-perf",
    user: { id: "u1", name: "xmon", email: "xmon@example.com", locale: "en" },
    projects: [
      { id: "p1", name: "Alpha" },
      { id: "p2", name: "Beta" },
    ],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    coordinatorChief: {
      threadId: "c1",
      chief: {
        conversationId: "c1",
        context: { tokens: 1000, contextWindow: 100_000, resumeExpiresInMs: 60_000 },
        conversationModel: { choice: { provider: "codex", modelId: "gpt-5.4" } },
      },
    },
    chief: {
      context: { tokens: 1000, contextWindow: 100_000, resumeExpiresInMs: 60_000 },
    },
    todos,
    machines: [],
    topModels: { models: [], updatedAt: 100 },
    routingSettings: { rules: [], ruleIssues: [] },
    modelSources: { sources: [] },
    providers: { providers: [] },
    ...extra,
  };
}

test("showWorkspace skips global animateLayout('spring') when no visible list structure changed or while streaming", () => {
  const calls: unknown[] = [];
  const origConfigure = LayoutAnimation.configureNext;
  LayoutAnimation.configureNext = ((config: unknown) => {
    calls.push(config);
  }) as typeof LayoutAnimation.configureNext;

  try {
    const todoA = { id: "t1", title: "Task 1", projectId: "p1", section: "working", phase: "building" } as CairnTodo;
    const todoAWaiting = { ...todoA, section: "needs_input", phase: "needs_input" } as CairnTodo;
    const todoFolded = { id: "t2", title: "Task 2", projectId: "p2", section: "working", phase: "building" } as CairnTodo;
    const todoFoldedMoved = { ...todoFolded, section: "needs_input", phase: "needs_input" } as CairnTodo;

    // 1. Both sidebar and right panel closed -> must NOT animate even when a todo section changes.
    sidebarOpen.set(false);
    rightOpen.set(false);
    liveStreamText.set("");
    bootstrapData.set(makeBootstrap([todoA]));
    calls.length = 0;
    showWorkspace(makeBootstrap([todoAWaiting]));
    expect(calls).toHaveLength(0);

    // 2. Sidebar open, right panel closed, change is inside a FOLDED project -> must NOT animate.
    sidebarOpen.set(true);
    foldedCoordinator.set(false);
    foldedProjects.set({ p1: false, p2: true });
    rightOpen.set(false);
    bootstrapData.set(makeBootstrap([todoA, todoFolded]));
    calls.length = 0;
    showWorkspace(makeBootstrap([todoA, todoFoldedMoved]));
    expect(calls).toHaveLength(0);

    // 3. Sidebar open, right panel open on a task-thread tab (NOT tasks list), visible sidebar item stays in same project/bucket -> must NOT animate.
    rightOpen.set(true);
    rightTabs.set([
      { id: "tab-tasks", kind: "tasks", title: "Tasks" },
      { id: "tab-t1", kind: "task-thread", title: "Task 1", todoId: "t1" },
    ]);
    activeRightTabId.set("tab-t1");
    bootstrapData.set(makeBootstrap([todoA]));
    calls.length = 0;
    showWorkspace(makeBootstrap([todoAWaiting]));
    expect(calls).toHaveLength(0);

    // 4. Right panel Tasks tab open -> section change IS visible -> MUST animate.
    activeRightTabId.set("tab-tasks");
    bootstrapData.set(makeBootstrap([todoA]));
    calls.length = 0;
    showWorkspace(makeBootstrap([todoAWaiting]));
    expect(calls).toHaveLength(1);

    // 5. Right panel Tasks tab open, but quiet update arrives while actively streaming -> must NOT trigger global layout spring.
    liveStreamText.set("streaming reply token...");
    bootstrapData.set(makeBootstrap([todoA]));
    calls.length = 0;
    showWorkspace(makeBootstrap([todoAWaiting]), { quiet: true });
    expect(calls).toHaveLength(0);
  } finally {
    liveStreamText.set("");
    LayoutAnimation.configureNext = origConfigure;
  }
});

test("app requests parent-filtered /api/oar/sessions and skips redundant storage.json bootstrap rewrites", async () => {
  const oarSessionUrls: string[] = [];
  let bootstrapTick = 0;
  const origSetItem = Storage.setItem.bind(Storage);
  const bootstrapWrites: string[] = [];
  Storage.setItem = (async (key: string, value: string) => {
    if (key.startsWith(STORAGE_KEYS.CACHE_BOOTSTRAP_PREFIX)) {
      bootstrapWrites.push(key);
    }
    return origSetItem(key, value);
  }) as typeof Storage.setItem;

  try {
    const todoWorker = {
      id: "t-worker-1",
      projectId: "p1",
      title: "Active worker",
      phase: "building",
      section: "working",
      oarSessionId: "oar-worker-1",
      updatedAt: BASE_AT + 10_000,
    };

    const app = await open("../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 820,
      storage: {
        [STORAGE_KEYS.APPEARANCE]: "light",
        [STORAGE_KEYS.ONBOARDING_DONE]: "1",
        [STORAGE_KEYS.HOST]: JSON.stringify({ url: HOST_URL, token: "tok-perf", source: "remote" }),
      },
      network: {
        "GET *api/bootstrap*": () => {
          bootstrapTick += 1;
          return {
            status: 200,
            headers: { etag: `W/"tick-${bootstrapTick}"` },
            body: makeBootstrap([todoWorker], {
              chief: {
                context: {
                  tokens: 1000,
                  contextWindow: 100_000,
                  resumeExpiresInMs: 60_000 - bootstrapTick * 1000,
                },
              },
              coordinatorChief: {
                threadId: "c1",
                chief: {
                  conversationId: "c1",
                  context: {
                    tokens: 1000,
                    contextWindow: 100_000,
                    resumeExpiresInMs: 60_000 - bootstrapTick * 1000,
                  },
                  conversationModel: { choice: { provider: "codex", modelId: "gpt-5.4" } },
                },
              },
            } as Partial<CairnBootstrap>),
          };
        },
        "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
        "GET *api/oar/sessions?*": (req: { url: string }) => {
          oarSessionUrls.push(req.url);
          return { status: 200, body: { sessions: [] } };
        },
        "GET *api/oar/sessions/oar-worker-1/records*": {
          status: 200,
          body: { records: [], latestGlobalSeq: 0, nativeAgents: [] },
        },
        "GET *api/oar/sessions/oar-worker-1": {
          status: 200,
          body: { id: "oar-worker-1", kind: "worker", status: "active", queuedInputs: [] },
        },
        "GET *api/teams/*/artifacts*": { status: 200, body: { artifacts: [], notes: [] } },
      },
    });

    await app.waitFor("conversation-pane");
    await app.waitFor("worker-row-t-worker-1");
    await app.wait(200);

    // Trigger opening worker view so helper sessions are queried too.
    await app.press("worker-row-t-worker-1");
    await app.wait(200);

    const coordUrl = oarSessionUrls.find((u) => u.includes("kind=coordinator"));
    const helperUrl = oarSessionUrls.find((u) => u.includes("kind=helper"));
    expect(coordUrl).toBeDefined();
    expect(coordUrl).toContain("parentChiefThreadId=c1");
    expect(coordUrl).not.toContain("limit=1000");
    expect(helperUrl).toBeDefined();
    expect(helperUrl).toContain("parentSessionId=oar-worker-1");
    expect(helperUrl).not.toContain("limit=1000");

    // Repeated quiet bootstrap refreshes where only volatile resumeExpiresInMs changes must not rewrite storage.json.
    const { refreshBootstrapQuiet } = await import("../../src/store/app-store");
    const writesAfterConnect = bootstrapWrites.length;
    await refreshBootstrapQuiet();
    await refreshBootstrapQuiet();
    await refreshBootstrapQuiet();
    expect(bootstrapWrites.length).toBe(writesAfterConnect);
  } finally {
    Storage.setItem = origSetItem;
  }
});

test("oarEntryGroupState with precomputed firstUserIdx matches default behavior across turns", () => {
  const entries: OarGroupableEntry[] = [
    { kind: "work", at: BASE_AT },
    { kind: "user", at: BASE_AT + 1_000 },
    { kind: "user", at: BASE_AT + 2_000 },
    { kind: "work", at: BASE_AT + 3_000, durationMs: 2_000 },
    { kind: "assistant", at: BASE_AT + 5_000 },
    { kind: "user", at: BASE_AT + 600_000 },
  ];
  const firstUserIdx = entries.findIndex((e) => e.kind === "user");
  for (let i = 0; i < entries.length; i += 1) {
    expect(oarEntryGroupState(entries, i, true, firstUserIdx)).toEqual(oarEntryGroupState(entries, i, true));
    expect(oarEntryGroupState(entries, i, false, firstUserIdx)).toEqual(oarEntryGroupState(entries, i, false));
  }
});
