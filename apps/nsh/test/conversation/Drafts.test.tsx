import { expect, type OpenOptions, test } from "nsh/test";
import { open } from "../open-app";
import { draftStorageKey, STORAGE_KEYS } from "../../src/lib/storage-keys";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen" },
  projects: [{ id: "p1", name: "cairn", icon: "flask-conical", color: "teal" }],
  todos: [{ id: "t1", title: "Fix drafts", projectId: "p1", phase: "running" }],
  machines: [{ id: "m1", name: "Studio", kind: "local", online: true }],
  chiefThreads: [
    { id: "chief-1", projectId: null },
    { id: "chief-p1", projectId: "p1" },
  ],
  coordinatorChief: { threadId: "chief-1" },
};

function createDraftServer(initial: Record<string, { content: string; updatedAt: number | null }> = {}) {
  const store = new Map(Object.entries(initial));
  let tick = 100;
  const scopeOf = (url: string) => url.split("/drafts/")[1]?.split("?")[0] ?? "";
  return {
    store,
    routes: {
      "GET *api/teams/team-demo/drafts/*": (req) => {
        const scope = scopeOf(req.url);
        return { status: 200, body: store.get(scope) ?? { content: "", updatedAt: null } };
      },
      "PUT *api/teams/team-demo/drafts/*": (req) => {
        const scope = scopeOf(req.url);
        const parsed = JSON.parse(req.body ?? "{}") as { content?: string };
        const content = parsed.content ?? "";
        if (content === "") {
          store.delete(scope);
          return { status: 200, body: { content: "", updatedAt: null } };
        }
        tick += 1;
        const snap = { content, updatedAt: tick };
        store.set(scope, snap);
        return { status: 200, body: snap };
      },
    } satisfies Network,
  };
}

const openDraftApp = (options: { storage?: Record<string, string>; network?: Network } = {}) =>
  open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", ...options.storage },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/todos/*/messages*": { status: 200, body: { messages: [] } },
      "POST *api/conversations/*/messages": { status: 201, body: { id: "m1" } },
      ...options.network,
    },
  });

test("isolates composer drafts across coordinator, project, and worker chats", async () => {
  const server = createDraftServer();
  const app = await openDraftApp({ network: server.routes });
  await app.waitFor("composer-input");

  await app.type("composer-input", "Coord draft");
  expect(app.value("composer-input")).toBe("Coord draft");

  await app.press("project-open-p1");
  await app.waitUntil(() => app.value("composer-input") === "");
  await app.type("composer-input", "Project draft");
  expect(app.value("composer-input")).toBe("Project draft");

  await app.press("worker-row-t1");
  await app.waitFor("task-thread-composer-input");
  expect(app.value("composer-input")).toBe("Project draft");
  await app.type("task-thread-composer-input", "Worker draft");
  expect(app.value("task-thread-composer-input")).toBe("Worker draft");

  await app.press("nav-coordinator");
  await app.waitUntil(() => app.value("composer-input") === "Coord draft");
  expect(app.value("task-thread-composer-input")).toBe("Worker draft");

  await app.press("project-open-p1");
  await app.waitUntil(() => app.value("composer-input") === "Project draft");

  await app.keyboard.press("mod+w");
  await app.waitUntil(() => !app.shows("task-thread-composer-input"));
  await app.press("worker-row-t1");
  await app.waitFor("task-thread-composer-input");
  await app.waitUntil(() => app.value("task-thread-composer-input") === "Worker draft");
});

test("restores server and local drafts across client restarts", async () => {
  const app = await openDraftApp({
    storage: {
      [draftStorageKey("chief")]: JSON.stringify({ content: "Local chief draft", updatedAt: 10, dirty: false }),
    },
    network: {
      "GET *api/teams/team-demo/drafts/chief": {
        status: 200,
        body: { content: "Local chief draft", updatedAt: 10 },
      },
      "GET *api/teams/team-demo/drafts/chief:p1": {
        status: 200,
        body: { content: "Server project draft", updatedAt: 20 },
      },
      "PUT *api/teams/team-demo/drafts/*": { status: 200, body: { content: "", updatedAt: 100 } },
    },
  });

  await app.waitFor("composer-input");
  await app.waitUntil(() => app.value("composer-input") === "Local chief draft");

  await app.press("project-open-p1");
  await app.waitUntil(() => app.value("composer-input") === "Server project draft");
});

test("clears draft locally and on server after successful send", async () => {
  const server = createDraftServer({
    chief: { content: "Unsent message", updatedAt: 50 },
  });
  const app = await openDraftApp({ network: server.routes });

  await app.waitFor("composer-input");
  await app.waitUntil(() => app.value("composer-input") === "Unsent message");

  await app.press("composer-send-btn");
  await app.waitUntil(() => app.value("composer-input") === "");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (r) =>
          r.method === "PUT" &&
          r.url.includes("/api/teams/team-demo/drafts/chief") &&
          r.body === JSON.stringify({ content: "" }),
      ),
  );
  expect(server.store.has("chief")).toBe(false);
});

test("keeps draft intact when server save fails", async () => {
  const app = await openDraftApp({
    network: {
      "GET *api/teams/team-demo/drafts/*": { status: 200, body: { content: "", updatedAt: null } },
      "PUT *api/teams/team-demo/drafts/chief": { status: 500, body: { error: "boom" } },
      "PUT *api/teams/team-demo/drafts/*": { status: 200, body: { content: "", updatedAt: 100 } },
    },
  });

  await app.waitFor("composer-input");
  await app.type("composer-input", "Keep on failure");
  await app.press("project-open-p1");
  await app.waitUntil(() => app.value("composer-input") === "");
  await app.press("nav-coordinator");
  await app.waitUntil(() => app.value("composer-input") === "Keep on failure");
});
