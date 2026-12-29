import { expect, type OpenOptions, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

type Sent = { path: string; body: Record<string, unknown> };

const start = (options: { picked?: string | null; machines?: unknown[]; refuses?: string; card?: boolean } = {}) => {
  let status = "waiting";
  let linked: unknown;
  const network: OpenOptions["network"] = {
    "GET *api/bootstrap": {
      status: 200,
      body: {
        teamId: "team-demo",
        user: { id: "u1", name: "Alex Chen" },
        projects: [{ id: "p1", name: "小店" }],
        todos: [],
        machines: options.machines ?? [{ id: "m1", name: "Mac Studio", kind: "local", online: true }],
        chiefThreads: [{ id: "chief-1", projectId: null }],
        coordinatorChief: { threadId: "chief-1" },
      },
    },
    "GET *conversations/chief-1/messages*": () => ({
      status: 200,
      body: {
        messages: [
          { id: "m1", role: "user", content: "改一下结账页", createdAt: 1 },
          ...(options.card
            ? [{ id: "code-1", role: "assistant", content: JSON.stringify({ kind: "request_project_code", requestId: "code-1", status, projectId: "p1", projectName: "小店", description: "关联后就去改结账页", askedFor: [], linked }), createdAt: 2 }]
            : []),
        ],
      },
    }),
    "POST *api/fs/pick": { status: 200, body: { path: options.picked ?? null } },
    "POST *team-demo/projects": { status: 201, body: { id: "p9", name: "x" } },
    "PATCH *api/projects/*": { status: 200, body: {} },
    "POST *team-demo/code-requests": (request) => {
      if (options.refuses) return { status: 400, body: { error: options.refuses } };
      const { decision, repository } = JSON.parse(String(request.body));
      status = decision === "link" ? "linked" : "declined";
      linked = decision === "link" ? { repoKind: repository.repoKind, label: repository.githubRepo ?? repository.localPath } : undefined;
      return { status: 200, body: { card: {} } };
    },
  };
  return open("../../App.tsx", { platform: "macos", width: 1280, height: 820, storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" }, network });
};

type App = Awaited<ReturnType<typeof start>>;

async function maybeShoot(app: App, name: string) {
  const path = `dist/nsh-screenshots/${name}.png`;
  if (process.env.NSH_SHOT_DIR || process.env.CAIRN_SHOT_DIR) {
    const picture = await app.screenshot(path);
    expect(picture.byteLength).toBeGreaterThan(1024);
    return;
  }
  try {
    const picture = await app.screenshot(path);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch {
  }
}

const sent = (app: App, end: string): Sent["body"][] =>
  app
    .requests()
    .filter((r) => r.method === "POST" && r.url.endsWith(end))
    .map((r) => JSON.parse(String(r.body)));
const said = (app: App) => app.texts().join(" ");

const sheet = async (options?: Parameters<typeof start>[0]) => {
  const app = await start(options);
  await app.waitFor("new-project-btn");
  await app.press("new-project-btn");
  await app.waitFor("create-project-sheet");
  return app;
};

test("a new project needs only a name, and code is an offer below the form", async () => {
  const app = await sheet();
  expect(said(app)).not.toContain("代码位置");
  expect(app.shows("code-target")).toBe(false);
  await app.type("project-name", "周报");
  await maybeShoot(app, "create-project-sheet");
  await app.press("create-project-sheet-confirm");
  await app.waitUntil(() => sent(app, "/projects").length === 1);
  expect(sent(app, "/projects")[0]).toEqual({ name: "周报" });
});

test("a picked folder fills the field and names the project", async () => {
  const app = await sheet({ picked: "/Users/alex/Code/shop" });
  await app.press("code-add-folder");
  await app.waitFor("code-target");
  await app.press("create-project-sheet-confirm");
  await app.waitUntil(() => sent(app, "/projects").length === 1);
  expect(sent(app, "/projects")[0]).toEqual({ name: "shop", kind: "local", localPath: "/Users/alex/Code/shop", localMachineId: "m1" });
});

test("a closed folder picker changes nothing, and a removed repository no longer blocks", async () => {
  const app = await sheet();
  await app.type("project-name", "周报");
  await app.press("code-add-folder");
  expect(app.shows("code-target")).toBe(false);
  await app.press("code-add-github");
  await app.waitFor("code-target");
  expect(app.enabled("create-project-sheet-confirm")).toBe(false);
  await app.press("code-clear");
  expect(app.enabled("create-project-sheet-confirm")).toBe(true);
});

test("a folder on another computer can be typed", async () => {
  const app = await sheet({ machines: [{ id: "m1", name: "Mac Studio", kind: "local", online: true }, { id: "m2", name: "Office PC", online: true }] });
  await app.press("code-add-folder");
  await app.waitFor("code-machine");
  await app.type("code-target", "D:\\work\\shop");
  await app.press("create-project-sheet-confirm");
  await app.waitUntil(() => sent(app, "/projects").length === 1);
  expect(sent(app, "/projects")[0]).toMatchObject({ name: "shop", localPath: "D:\\work\\shop" });
});

test("the card in the conversation links code and becomes its receipt", async () => {
  const app = await start({ card: true });
  await app.waitFor("code-card-code-1");
  expect(said(app)).toContain("「小店」的代码在哪里？");
  expect(said(app)).not.toContain("request_project_code");
  await maybeShoot(app, "code-card-waiting");
  await app.press("code-add-github");
  await app.type("code-target", "acme/shop");
  await app.press("code-link");
  await app.waitFor("code-receipt-code-1");
  expect(sent(app, "/code-requests")).toEqual([{ decision: "link", requestId: "code-1", repository: { repoKind: "github", githubRepo: "acme/shop" } }]);
  expect(said(app)).toContain("已关联 acme/shop");
  await maybeShoot(app, "code-card-linked");
});

test("a refused repository says why and keeps what was typed", async () => {
  const app = await start({ card: true, refuses: "connect GitHub first to bind a GitHub repository" });
  await app.waitFor("code-card-code-1");
  await app.press("code-add-github");
  await app.type("code-target", "acme/shop");
  await app.press("code-link");
  await app.waitFor("code-problem");
  expect(app.shows("code-target")).toBe(true);
});

test("declining leaves a way back", async () => {
  const app = await start({ card: true });
  await app.waitFor("code-card-code-1");
  await app.press("code-decline");
  await app.waitFor("code-receipt-code-1");
  expect(sent(app, "/code-requests")).toEqual([{ decision: "cancel", requestId: "code-1" }]);
  await app.press("code-reopen");
  await app.waitFor("code-add-github");
});
