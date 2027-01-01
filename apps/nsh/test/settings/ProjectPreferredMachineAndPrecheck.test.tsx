import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

test("GitHub and multi-repo projects expose preferred execution machine picker and warn immediately on missing sign-in or offline runner", async () => {
  const projectPatches: Array<{ id: string; body: Record<string, unknown> }> = [];
  const machinePatches: Array<{ id: string; body: Record<string, unknown> }> = [];
  let failGhOnce = true;

  const projects: Record<string, Record<string, unknown>> = {
    "p-gh": {
      id: "p-gh",
      name: "Cairn Web",
      repoKind: "github",
      githubRepo: "cairn-workspace/cairn",
      baseBranch: "main",
      landingMode: "branch",
      preferredMachineId: null,
    },
    "p-multi": {
      id: "p-multi",
      name: "Platform Monorepo",
      repoKind: "github",
      baseBranch: "main",
      landingMode: "branch",
      preferredMachineId: null,
      repositories: [
        { id: "r1", repoKind: "github", githubRepo: "cairn-workspace/cairn", baseBranch: "main", isDefault: true },
        { id: "r2", repoKind: "github", githubRepo: "cairn-workspace/nsh", baseBranch: "main", isDefault: false },
      ],
    },
    "p-local": {
      id: "p-local",
      name: "Local Scratch",
      repoKind: "local",
      localPath: "/Users/demo/scratch",
      localMachineId: "m1",
      baseBranch: "main",
      landingMode: "branch",
    },
  };

  const machines = [
    {
      id: "m1",
      name: "Mac Studio",
      hostname: "studio.local",
      online: true,
      acceptsAutoDispatch: true,
      capabilities: {
        os: "macos",
        arch: "arm64",
        accounts: {
          claude: { accounts: [{ id: "acc-claude-1", label: "Pro" }] },
        },
      },
    },
    {
      id: "m2",
      name: "Linux Build",
      hostname: "build-01.local",
      online: true,
      acceptsAutoDispatch: true,
      capabilities: {
        os: "linux",
        arch: "x64",
        accounts: {
          claude: { accounts: [] },
          codex: { accounts: [{ id: "acc-codex-1", label: "Plus" }] },
        },
      },
    },
    {
      id: "m3",
      name: "Offline Box",
      hostname: "offline.local",
      online: false,
      acceptsAutoDispatch: true,
      capabilities: {
        os: "linux",
        arch: "x64",
        accounts: {},
      },
    },
  ];

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": () => ({
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          defaultMachineId: "m1",
          projects: Object.values(projects),
          todos: [],
          prs: [],
          machines,
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: {
            threadId: "chief-1",
            chief: {
              conversationModel: {
                choice: {
                  provider: "claude",
                  modelId: "claude-sonnet-4-6",
                },
              },
            },
          },
          skills: [],
        },
      }),
      "GET *api/conversations/chief-1/messages*": { status: 200, body: { messages: [] } },
      "GET *api/projects/*/branches": { status: 200, body: { defaultBranch: "main", branches: ["main"] } },
      "PATCH *api/projects/*": (req) => {
        const id = req.url.split("/").at(-1)?.split("?")[0] ?? "";
        const body = (typeof req.body === "string" ? JSON.parse(req.body) : (req.body ?? {})) as Record<string, unknown>;
        projectPatches.push({ id, body });
        if (id === "p-gh" && body.preferredMachineId === "m2" && failGhOnce) {
          failGhOnce = false;
          return { status: 500, body: { error: "Temporary runner save error" } };
        }
        projects[id] = { ...projects[id], ...body };
        return { status: 200, body: projects[id] };
      },
      "PATCH *api/machines/*": (req) => {
        const id = req.url.split("/").at(-1)?.split("?")[0] ?? "";
        const body = (typeof req.body === "string" ? JSON.parse(req.body) : (req.body ?? {})) as Record<string, unknown>;
        machinePatches.push({ id, body });
        const found = machines.find((m) => m.id === id) ?? machines[0];
        return { status: 200, body: { ...found, ...body } };
      },
    },
  });

  const captureDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-projects");
  await app.waitFor("settings-project-row-p-gh");

  await app.press("settings-project-row-p-gh");
  await app.waitFor("project-settings-detail-p-gh");
  await app.waitFor("git-preferred-machine-p-gh");
  expect(app.count("git-local-machine-p-gh")).toBe(0);
  expect(app.count("git-runner-warning-p-gh")).toBe(0);

  await app.press("git-preferred-machine-p-gh");
  await app.chooseMenuItem("Linux Build");
  await app.waitUntil(() => app.shows("toast-banner") && app.texts().some((line) => line.includes("Temporary runner save error")));
  expect(app.count("git-runner-warning-p-gh")).toBe(0);

  await app.press("git-preferred-machine-p-gh");
  await app.chooseMenuItem("Linux Build");
  await app.waitUntil(() => projectPatches.filter((p) => p.id === "p-gh" && p.body.preferredMachineId === "m2").length === 2);
  await app.waitUntil(
    () =>
      app.shows("toast-banner") &&
      app.shows("runner-precheck-open-accounts") &&
      app.texts().some((line) => line.includes("Linux Build") && line.includes("Claude")),
  );
  expect(app.count("git-runner-warning-p-gh")).toBe(0);
  await app.screenshot(`${captureDir}/01-github-preferred-machine-missing-account.png`).catch(() => undefined);

  await app.press("git-preferred-machine-p-gh");
  await app.chooseMenuItem("Offline Box");
  await app.waitUntil(() => projectPatches.some((p) => p.id === "p-gh" && p.body.preferredMachineId === "m3"));
  await app.waitUntil(
    () =>
      app.shows("toast-banner") &&
      app.shows("runner-precheck-open-devices") &&
      app.texts().some((line) => line.includes("Offline Box")),
  );
  expect(app.count("git-runner-warning-p-gh")).toBe(0);
  await app.screenshot(`${captureDir}/02-github-preferred-machine-offline.png`).catch(() => undefined);

  await app.press("git-preferred-machine-p-gh");
  await app.chooseMenuItem("Mac Studio");
  await app.waitUntil(() => projectPatches.some((p) => p.id === "p-gh" && p.body.preferredMachineId === "m1"));
  await app.waitUntil(() => app.shows("toast-banner") && !app.shows("runner-precheck-open-devices") && !app.shows("runner-precheck-open-accounts"));
  expect(app.count("git-runner-warning-p-gh")).toBe(0);

  await app.press("project-settings-back");
  await app.waitFor("settings-project-row-p-multi");
  await app.press("settings-project-row-p-multi");
  await app.waitFor("git-preferred-machine-p-multi");
  await app.press("git-preferred-machine-p-multi");
  await app.chooseMenuItem("Linux Build");
  await app.waitUntil(() => projectPatches.some((p) => p.id === "p-multi" && p.body.preferredMachineId === "m2"));
  await app.waitUntil(
    () =>
      app.shows("toast-banner") &&
      app.shows("runner-precheck-open-accounts") &&
      app.texts().some((line) => line.includes("Linux Build") && line.includes("Claude")),
  );
  expect(app.count("git-runner-warning-p-multi")).toBe(0);

  await app.press("project-settings-back");
  await app.waitFor("settings-project-row-p-local");
  await app.press("settings-project-row-p-local");
  await app.waitFor("git-local-machine-p-local");
  expect(app.count("git-preferred-machine-p-local")).toBe(0);

  await app.press("settings-nav-machines");
  await app.waitFor("settings-machines-section");
  await app.waitFor("inspect-m2");
  await app.press("inspect-m2");
  await app.waitFor("machine-detail-set-default-m2");
  await app.press("machine-detail-set-default-m2");
  await app.waitUntil(() => machinePatches.some((p) => p.id === "m2" && p.body.isDefault === true));
  await app.waitFor("toast-banner");
  expect(app.texts().some((line) => line.includes("Linux Build") && line.includes("Claude"))).toBe(true);
  await app.screenshot(`${captureDir}/03-default-runner-switch-missing-account-toast.png`).catch(() => undefined);
});
