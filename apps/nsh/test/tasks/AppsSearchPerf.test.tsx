import { expect, test } from "nsh/test";
import { t } from "../../src/i18n";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

test("apps directory search settles to the final query count without backlog and connects on first press", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "cairn", icon: "flask-conical", color: "teal" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
          skills: [],
        },
      },
      "GET *mcp-connectors": { status: 200, body: [] },
      "POST *mcp-connectors": { status: 201, body: { id: "c1" } },
      "POST *mcp-connectors/oauth/start": {
        status: 200,
        body: { authorizationUrl: "https://linear.app/authorize" },
      },
    },
  });

  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-apps");
  await app.press("apps-search-open");

  const linearStart = Date.now();
  await app.type("apps-search-input", "linear");
  const linearMs = Date.now() - linearStart;
  expect(app.value("apps-search-input")).toBe("linear");
  expect(app.shows("catalog-add-linear")).toBe(true);
  expect(app.texts()).toContain(t("apps.catalogNotConnectedCount", { count: 3 }));
  await app.screenshot(`${SHOT_DIR}/01-apps-search-linear.png`).catch(() => undefined);

  await app.press("catalog-add-linear");
  await app.waitUntil(() => app.openedUrls().length === 1);
  expect(app.openedUrls()[0]).toBe("https://linear.app/authorize");

  await app.clear("apps-search-input");
  const context7Start = Date.now();
  await app.type("apps-search-input", "context7");
  const context7Ms = Date.now() - context7Start;
  expect(app.value("apps-search-input")).toBe("context7");
  expect(app.shows("catalog-add-context7")).toBe(true);
  expect(app.texts()).toContain(t("apps.catalogNotConnectedCount", { count: 2 }));
  await app.screenshot(`${SHOT_DIR}/02-apps-search-context7.png`).catch(() => undefined);

  await app.press("catalog-add-context7");
  await app.waitUntil(
    () =>
      app
        .requests()
        .filter((r) => r.method === "POST" && new URL(r.url).pathname === "/api/teams/team-demo/mcp-connectors")
        .length === 1,
  );
  expect(linearMs).toBeLessThan(1500);
  expect(context7Ms).toBeLessThan(1500);
});
