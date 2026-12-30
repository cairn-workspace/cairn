import { expect, test } from "nsh/test";
import { openChinese as open } from "../open-app";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

test("sessions modal lists cross-machine coding sessions, creates folder sessions, and binds repositories in dark mode", async () => {
  let bootstrapCalls = 0;
  const createdProjects: Array<Record<string, unknown>> = [];
  const app = await open("../../App.tsx", {
    platform: "ios",
    colorScheme: "dark",
    storage: { ...SIGNED_IN, [STORAGE_KEYS.APPEARANCE]: "dark" },
    network: {
      ...NETWORK,
      "GET *api/bootstrap": (req) => {
        bootstrapCalls += 1;
        const base = NETWORK["GET *api/bootstrap"];
        return typeof base === "function" ? base(req) : base;
      },
      "POST *api/teams/*/projects": (req) => {
        const body = typeof req.body === "string" ? (JSON.parse(req.body) as Record<string, unknown>) : {};
        createdProjects.push(body);
        return { status: 200, body: { id: `p-created-${createdProjects.length}`, ...body } };
      },
    },
  });
  await app.waitFor("phone-sessions");
  await app.press("phone-sessions");
  await app.waitFor("phone-sessions-sheet");
  await app.waitFor("phone-sessions-close");
  await app.waitFor("phone-sessions-refresh");
  await app.waitFor("phone-sessions-new-folder");
  await app.waitFor("phone-sessions-add-repo");
  await app.waitFor("phone-session-active-t-run");
  await app.waitFor("phone-session-recent-t-merge");
  expect(app.count("phone-session-machine-mark-m1")).toBe(1);
  expect(app.shows("text:Sessions")).toBe(false);
  expect(app.shows("text:执行机与任务") || app.shows("text:Workers & Computers")).toBe(true);
  expect(app.shows("text:运行中的 Worker") || app.shows("text:Active workers")).toBe(true);

  const closeBox = app.layout("phone-sessions-close")!;
  const refreshBox = app.layout("phone-sessions-refresh")!;
  const folderBox = app.layout("phone-sessions-new-folder")!;
  const repoBox = app.layout("phone-sessions-add-repo")!;
  expect(closeBox.width >= 44 && closeBox.height >= 44).toBe(true);
  expect(refreshBox.width >= 44 && refreshBox.height >= 44).toBe(true);
  expect(folderBox.height >= 44).toBe(true);
  expect(repoBox.height >= 44).toBe(true);

  await app.screenshot("dist/nsh-screenshots/01-ios-sessions-modal-dark.png").catch(() => undefined);

  const beforeRefresh = bootstrapCalls;
  await app.press("phone-sessions-refresh");
  await app.waitUntil(() => bootstrapCalls > beforeRefresh);

  await app.press("phone-sessions-new-folder");
  await app.waitFor("phone-sessions-folder-path");
  await app.screenshot("dist/nsh-screenshots/02-ios-sessions-folder-dark.png").catch(() => undefined);
  await app.type("phone-sessions-folder-path", "~/code/mobile-app");
  await app.press("phone-sessions-folder-submit");
  await app.waitUntil(() => createdProjects.length === 1);
  expect(createdProjects[0]).toMatchObject({
    kind: "local",
    localPath: "~/code/mobile-app",
    localMachineId: "m1",
  });
  await app.waitUntil(() => app.count("phone-sessions-sheet") === 0);

  await app.press("phone-back");
  await app.waitFor("phone-sessions");
  await app.press("phone-sessions");
  await app.waitFor("phone-sessions-add-repo");
  await app.press("phone-sessions-add-repo");
  await app.waitFor("phone-sessions-repo-input");
  await app.type("phone-sessions-repo-input", "acme/ios-client");
  await app.press("phone-sessions-repo-submit");
  await app.waitUntil(() => createdProjects.length === 2);
  expect(createdProjects[1]).toMatchObject({
    kind: "github",
    githubRepo: "acme/ios-client",
  });
  await app.waitUntil(() => app.count("phone-sessions-sheet") === 0);

  await app.press("phone-back");
  await app.waitFor("phone-sessions");
  await app.press("phone-sessions");
  await app.waitFor("phone-session-recent-t-merge");
  await app.press("phone-session-recent-t-merge");
  await app.waitUntil(() => app.count("phone-sessions-sheet") === 0);
  await app.waitFor("right-panel");
});

test("sessions modal keeps inline error visible on project create failure until dismissed or retried", async () => {
  let attempts = 0;
  const app = await open("../../App.tsx", {
    platform: "ios",
    colorScheme: "light",
    storage: { ...SIGNED_IN, [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      ...NETWORK,
      "POST *api/teams/*/projects": (req) => {
        attempts += 1;
        if (attempts === 1) {
          return { status: 500, body: { error: "Repository path not found" } };
        }
        const body = typeof req.body === "string" ? (JSON.parse(req.body) as Record<string, unknown>) : {};
        return { status: 200, body: { id: "p-ios-recovered", ...body } };
      },
    },
  });

  await app.waitFor("phone-sessions");
  await app.press("phone-sessions");
  await app.waitFor("phone-sessions-new-folder");
  await app.press("phone-sessions-new-folder");
  await app.waitFor("phone-sessions-folder-path");
  await app.type("phone-sessions-folder-path", "~/code/broken-app");
  await app.press("phone-sessions-folder-submit");

  await app.waitFor("phone-sessions-error");
  expect(app.count("phone-sessions-sheet")).toBe(1);
  expect(attempts).toBe(1);
  expect(app.texts().some((line) => line.includes("Repository path not found"))).toBe(true);

  await app.press("phone-sessions-error-dismiss");
  await app.waitUntil(() => app.count("phone-sessions-error") === 0);

  await app.press("phone-sessions-folder-submit");
  await app.waitUntil(() => attempts === 2);
  await app.waitUntil(() => app.count("phone-sessions-sheet") === 0);
});
