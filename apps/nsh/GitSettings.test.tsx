import { expect, type OpenOptions, test } from "nsh/test";
import { open } from "./test/open-app";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

const start = (network: Network = {}) =>
  open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { "cairn.onboarded.v1": "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [
            {
              id: "p-gh",
              name: "cairn",
              repoKind: "github",
              githubRepo: "cairn-workspace/cairn",
              baseBranch: "main",
              landingMode: "branch",
              shipInstruction: "Squash merge after CI is green",
            },
            {
              id: "p-local",
              name: "local-tool",
              repoKind: "local",
              localPath: "/Users/alex/code/local-tool",
              localMachineId: "m1",
              baseBranch: "develop",
              landingMode: "main",
            },
            {
              id: "p-plain",
              name: "notes",
            },
          ],
          todos: [
            {
              id: "t-pr-1",
              title: "Fix watcher retry loop",
              projectId: "p-gh",
              phase: "review",
              section: "needs_input",
            },
          ],
          prs: [
            {
              buildId: "b1",
              threadId: "t-pr-1",
              projectId: "p-gh",
              repo: "cairn-workspace/cairn",
              number: 6071,
              title: "Restore PR CI check watcher",
              url: "https://github.com/cairn-workspace/cairn/pull/6071",
              state: "open",
              mergeState: "unstable",
              additions: 120,
              deletions: 10,
              branch: "qa-fix/6068",
              base: "main",
              checks: {
                passed: 4,
                failed: 1,
                running: 0,
                total: 5,
                failedNames: ["vitest-light"],
              },
              head: "abc1234",
              checksReadFor: "abc1234",
              verdict: null,
              autoFix: true,
              mergeWhenReady: false,
              autoArchive: false,
              dismissed: false,
              blockedSince: null,
              wakeRounds: 2,
              lastReadAt: 1700000000000,
            },
            {
              buildId: "b2",
              threadId: "t-pr-2",
              projectId: "p-gh",
              repo: "cairn-workspace/cairn",
              number: 6082,
              title: "Harden scheduler backoff",
              url: "https://github.com/cairn-workspace/cairn/pull/6082",
              state: "open",
              mergeState: "clean",
              additions: 40,
              deletions: 5,
              branch: "qa-fix/6082",
              base: "main",
              checks: {
                passed: 5,
                failed: 0,
                running: 0,
                total: 5,
                failedNames: [],
              },
              head: "def5678",
              checksReadFor: "def5678",
              verdict: { result: "pass", judgedHead: "def5678" },
              autoFix: false,
              mergeWhenReady: false,
              autoArchive: false,
              dismissed: false,
              blockedSince: null,
              wakeRounds: 10,
              lastReadAt: 1700000000000,
            },
          ],
          machines: [
            { id: "m1", name: "Studio", kind: "local", online: true },
            { id: "m2", name: "Mini", kind: "local", online: true },
          ],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
          skills: [],
        },
      },
      "GET *api/conversations/chief-1/messages*": { status: 200, body: { messages: [] } },
      "GET *api/conversations/t-pr-1/messages*": { status: 200, body: { messages: [] } },
      "GET *api/teams/team-demo/usage/daily*": { status: 200, body: { days: [], machines: [] } },
      "GET *api/projects/p-gh/branches": {
        status: 200,
        body: { defaultBranch: "main", branches: ["main", "release", "next"] },
      },
      "GET *api/projects/p-local/branches": {
        status: 200,
        body: { defaultBranch: "develop", branches: ["develop", "main"] },
      },
      "PATCH *api/projects/p-gh": {
        status: 200,
        body: {
          id: "p-gh",
          name: "cairn",
          repoKind: "github",
          githubRepo: "cairn-workspace/cairn-next",
          baseBranch: "release",
          landingMode: "main",
        },
      },
      "PATCH *api/projects/p-local": {
        status: 200,
        body: {
          id: "p-local",
          name: "local-tool",
          repoKind: "local",
          localPath: "/Users/alex/code/local-tool",
          localMachineId: "m2",
          baseBranch: "develop",
          landingMode: "main",
        },
      },
      ...network,
    },
  });

const sent = (app: Awaited<ReturnType<typeof start>>, method: string, path: string) =>
  app
    .requests()
    .filter((r) => r.method === method && new URL(r.url).pathname === path)
    .map((r) => JSON.parse(String(r.body ?? "null")));

async function openGitSettings(app: Awaited<ReturnType<typeof start>>) {
  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-git");
  await app.waitFor("git-autofix-summary");
}

test("Git settings page shows default-on AutoFix status without an extra toggle and omits external PR links", async () => {
  const app = await start();
  await openGitSettings(app);

  expect(app.shows("git-autofix-toggle")).toBe(false);
  expect(app.shows("git-pr-external-link-6071")).toBe(false);

  const visible = app.texts().join(" ");
  expect(visible).toContain("默认开启");
  expect(visible).toContain("cairn-workspace/cairn #6071");
  expect(visible).toContain("qa-fix/6068 → main");
  expect(visible).toContain("vitest-light");
  expect(visible).toContain("自动修复中");
  expect(visible).toContain("cairn-workspace/cairn #6082");
  expect(visible).toContain("已达上限暂停");

  expect(app.shows("git-pr-open-task-6071")).toBe(true);
  expect(app.shows("git-pr-open-task-6082")).toBe(false);

  await app.press("git-pr-open-task-6071");
  await app.waitUntil(() => !app.shows("settings-window"));
  expect(app.openedUrls()).toEqual([]);
});

test("Git settings page displays repository settings and patches baseBranch, landingMode, and githubRepo", async () => {
  const app = await start();
  await openGitSettings(app);

  const visible = app.texts().join(" ");
  expect(visible).toContain("cairn-workspace/cairn");
  expect(visible).toContain("/Users/alex/code/local-tool");
  expect(visible).toContain("未关联仓库");

  await app.press("git-landing-mode-p-gh");
  await app.chooseMenuItem("目标分支");
  await app.waitUntil(() => sent(app, "PATCH", "/api/projects/p-gh").length === 1);
  expect(sent(app, "PATCH", "/api/projects/p-gh")[0]).toEqual({ landingMode: "main" });

  await app.waitUntil(() => app.requests().some((r) => r.url.endsWith("/api/projects/p-gh/branches")));
  await app.press("git-base-branch-p-gh");
  await app.chooseMenuItem("release");
  await app.waitUntil(() => sent(app, "PATCH", "/api/projects/p-gh").length === 2);
  expect(sent(app, "PATCH", "/api/projects/p-gh")[1]).toEqual({ baseBranch: "release" });

  await app.press("git-edit-repo-p-gh");
  await app.clear("git-repo-input-p-gh");
  await app.type("git-repo-input-p-gh", "not-a-valid-repo");
  await app.press("git-repo-save-p-gh");
  expect(app.texts().join(" ")).toContain("格式应为 owner/repo");
  expect(sent(app, "PATCH", "/api/projects/p-gh").length).toBe(2);

  await app.clear("git-repo-input-p-gh");
  await app.type("git-repo-input-p-gh", "https://github.com/cairn-workspace/cairn-next.git");
  await app.press("git-repo-save-p-gh");
  await app.waitUntil(() => sent(app, "PATCH", "/api/projects/p-gh").length === 3);
  expect(sent(app, "PATCH", "/api/projects/p-gh")[2]).toEqual({ githubRepo: "cairn-workspace/cairn-next" });
});

test("Git settings header search filters repositories and PR rows", async () => {
  const app = await start();
  await openGitSettings(app);

  await app.press("git-search-open");
  await app.type("git-search-input", "local-tool");
  expect(app.shows("git-project-p-local")).toBe(true);
  expect(app.shows("git-project-p-gh")).toBe(false);
  expect(app.shows("git-pr-row-6071")).toBe(false);
});
