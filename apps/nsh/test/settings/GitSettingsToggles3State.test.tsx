import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

test("GitSection AutoFix and WorktreeSettings auto-archive toggles surface Toast-only errors without duplicate inline banners", async () => {
  let gitSettings = { branchPrefix: "cairn", autoFixNewPrs: true, autoArchiveMerged: false };
  const counts: Record<string, number> = {};
  const failOnce: Record<string, string> = {
    autoFixNewPrs: "AutoFix service unavailable",
    autoArchiveMerged: "Archive setting write timed out",
  };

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
          projects: [],
          todos: [],
          prs: [],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
          skills: [],
          gitSettings,
        },
      }),
      "GET *api/conversations/chief-1/messages*": { status: 200, body: { messages: [] } },
      "GET *api/teams/team-demo/usage/daily*": { status: 200, body: { days: [], machines: [] } },
      "GET *api/teams/team-demo/worktrees": { status: 200, body: { worktrees: [] } },
      "PATCH *api/teams/team-demo/git-settings": (req) => {
        const body = (typeof req.body === "string" ? JSON.parse(req.body) : (req.body ?? {})) as Record<string, unknown>;
        const key = Object.keys(body)[0] ?? "unknown";
        counts[key] = (counts[key] ?? 0) + 1;
        if (failOnce[key] && counts[key] === 1) return { status: 503, body: { error: failOnce[key] } };
        gitSettings = { ...gitSettings, ...body };
        return { status: 200, body: gitSettings };
      },
    },
  });

  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-advanced");
  await app.press("settings-nav-git");
  await app.waitFor("git-autofix-toggle");

  await app.nativeEvent("git-autofix-toggle", "change", { checked: false });
  await app.waitFor("toast-banner");
  expect(app.texts().some((line) => line.includes("AutoFix service unavailable"))).toBe(true);
  expect(app.count("git-autofix-error")).toBe(0);

  await app.nativeEvent("git-auto-archive", "change", { checked: true });
  await app.waitUntil(() => app.texts().some((line) => line.includes("Archive setting write timed out")));
  expect(app.count("git-auto-archive-error")).toBe(0);

  await app.nativeEvent("git-autofix-toggle", "change", { checked: false });
  await app.waitUntil(() => counts.autoFixNewPrs === 2);

  await app.nativeEvent("git-auto-archive", "change", { checked: true });
  await app.waitUntil(() => counts.autoArchiveMerged === 2);
});
