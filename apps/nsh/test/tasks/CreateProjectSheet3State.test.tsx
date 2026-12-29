import { expect, test } from "nsh/test";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";
import { open } from "../open-app";

test("create project sheet shows pending, inline failure on server error, and recovers on retry", async () => {
  let attempts = 0;
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: SIGNED_IN,
    network: {
      ...NETWORK,
      "POST *api/teams/*/projects": (req) => {
        attempts += 1;
        if (attempts === 1) {
          return { status: 500, body: { error: "Workspace disk is full" } };
        }
        const body = typeof req.body === "string" ? (JSON.parse(req.body) as Record<string, unknown>) : {};
        return { status: 200, body: { id: "p-recovered", ...body } };
      },
    },
  });

  await app.waitFor("new-project-btn");
  await app.press("new-project-btn");
  await app.waitFor("create-project-sheet");
  await app.type("project-name", "Retry Demo");
  await app.press("create-project-sheet-confirm");

  await app.waitFor("create-project-sheet-error");
  expect(app.count("create-project-sheet")).toBe(1);
  expect(attempts).toBe(1);
  expect(app.texts().some((line) => line.includes("Workspace disk is full"))).toBe(true);

  await app.press("create-project-sheet-error-dismiss");
  await app.waitUntil(() => app.count("create-project-sheet-error") === 0);

  await app.press("create-project-sheet-confirm");
  await app.waitUntil(() => attempts === 2);
  await app.waitUntil(() => app.count("create-project-sheet") === 0);
});
