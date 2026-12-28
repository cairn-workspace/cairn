import { expect, test } from "nsh/test";
import { NETWORK, SIGNED_IN } from "./feature-map/world";
import { open } from "./test/open-app";

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function openMenuAndSheet(app: Awaited<ReturnType<typeof open>>) {
  await app.waitFor("open-settings-btn");
  await app.press("open-settings-btn");
  await app.waitFor("account-menu-feedback");
  await app.press("account-menu-feedback");
  await app.waitFor("feedback-sheet");
}

test("feedback sheet submits through account menu with busy guard and settles with issue link", async () => {
  const bodies: Array<{ reportId?: string; message?: string; includeLogs?: boolean }> = [];
  const app = await open("./App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: SIGNED_IN,
    network: {
      ...NETWORK,
      "POST *api/feedback": (req) => {
        const body = (typeof req.body === "string" ? JSON.parse(req.body) : {}) as (typeof bodies)[number];
        bodies.push(body);
        return {
          status: 201,
          delay: 1600,
          body: {
            ok: true,
            id: "cairn-workspace/cairn#4321",
            reportId: body.reportId,
            status: "sent",
            issueUrl: "https://github.com/cairn-workspace/cairn/issues/4321",
            issueNumber: 4321,
          },
        };
      },
    },
  });

  await openMenuAndSheet(app);
  expect(app.enabled("feedback-sheet-confirm")).toBe(false);

  await app.type("feedback-message", "Windows MCP helper failed to start");
  expect(app.enabled("feedback-sheet-confirm")).toBe(true);
  const idleConfirm = app.layout("feedback-sheet-confirm")!;

  await app.press("feedback-sheet-confirm");
  await app.waitUntil(() => bodies.length === 1);
  await app.wait(80);
  expect(app.enabled("feedback-sheet-confirm")).toBe(false);
  const busyConfirm = app.layout("feedback-sheet-confirm")!;
  expect(Math.abs(busyConfirm.y - idleConfirm.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(busyConfirm.width - idleConfirm.width)).toBeLessThanOrEqual(1);
  try {
    await app.press("feedback-sheet-confirm");
  } catch {
    // busy confirm button is natively disabled
  }
  expect(app.enabled("feedback-sheet-confirm")).toBe(false);
  expect(bodies.length).toBe(1);
  expect(bodies[0]?.message).toBe("Windows MCP helper failed to start");
  expect(bodies[0]?.includeLogs).toBe(true);
  expect(app.shows("feedback-settled")).toBe(false);

  await app.waitFor("feedback-settled", { timeout: 15000 });
  expect(app.shows("feedback-view-issue")).toBe(true);
  expect(app.shows("feedback-sheet-cancel")).toBe(false);
  expect(bodies[0]?.reportId).toBeTruthy();

  await app.press("feedback-view-issue");
  await app.waitUntil(() => app.openedUrls().length === 1);
  expect(app.openedUrls()[0]).toBe("https://github.com/cairn-workspace/cairn/issues/4321");

  await app.press("feedback-sheet-confirm");
  await app.waitUntil(() => app.count("feedback-sheet") === 0);

  await openMenuAndSheet(app);
  expect(app.value("feedback-message")).toBe("");
  expect(app.shows("feedback-settled")).toBe(false);
});

test("422 shows inline error with zero shift and draft intact until retry and reuses reportId for queued outcome", async () => {
  const bodies: Array<{ reportId?: string; message?: string }> = [];
  const app = await open("./App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: SIGNED_IN,
    network: {
      ...NETWORK,
      "POST *api/feedback": (req) => {
        const body = (typeof req.body === "string" ? JSON.parse(req.body) : {}) as (typeof bodies)[number];
        bodies.push(body);
        if (bodies.length === 1) {
          return {
            status: 422,
            body: { error: "relay rejected report (HTTP 413)", reportId: body.reportId, status: "rejected" },
          };
        }
        return {
          status: 201,
          body: { ok: true, id: "queued-1", reportId: body.reportId, status: "queued" },
        };
      },
    },
  });

  await openMenuAndSheet(app);
  await app.type("feedback-message", "Keep my draft safe");
  const idleConfirm = app.layout("feedback-sheet-confirm")!;
  await app.press("feedback-sheet-confirm");

  await app.waitFor("feedback-sheet-error");
  const errorConfirm = app.layout("feedback-sheet-confirm")!;
  expect(Math.abs(errorConfirm.y - idleConfirm.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(errorConfirm.width - idleConfirm.width)).toBeLessThanOrEqual(1);
  expect(app.shows("feedback-settled")).toBe(false);
  expect(app.value("feedback-message")).toBe("Keep my draft safe");
  expect(app.texts().some((line) => line.includes("HTTP 413"))).toBe(true);

  await app.press("feedback-sheet-confirm");
  await app.waitFor("feedback-settled", { timeout: 15000 });
  expect(bodies.length).toBe(2);
  expect(bodies[0]?.reportId).toBe(bodies[1]?.reportId);
  expect(app.shows("feedback-view-issue")).toBe(false);

  await app.press("feedback-sheet-confirm");
  await app.waitUntil(() => app.count("feedback-sheet") === 0);

  await openMenuAndSheet(app);
  expect(app.value("feedback-message")).toBe("");
  expect(app.shows("feedback-settled")).toBe(false);
});

test("dismissing inline error keeps draft and clears error slot", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: SIGNED_IN,
    network: {
      ...NETWORK,
      "POST *api/feedback": {
        status: 422,
        body: { error: "relay rejected report (HTTP 400)", status: "rejected" },
      },
    },
  });

  await openMenuAndSheet(app);
  await app.type("feedback-message", "Keep after dismiss");
  await app.press("feedback-sheet-confirm");
  await app.waitFor("feedback-sheet-error");
  await app.press("feedback-sheet-error-dismiss");
  await app.waitUntil(() => !app.shows("feedback-sheet-error"));
  expect(app.value("feedback-message")).toBe("Keep after dismiss");
  expect(app.enabled("feedback-sheet-confirm")).toBe(true);
});

test("closing mid-flight ignores stale completion and next open starts clean", async () => {
  let sentCount = 0;
  const app = await open("./App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: SIGNED_IN,
    network: {
      ...NETWORK,
      "POST *api/feedback": () => {
        sentCount += 1;
        return {
          status: 201,
          delay: 1200,
          body: {
            ok: true,
            id: "late-1",
            reportId: "late-1",
            status: "sent",
            issueUrl: "https://github.com/cairn-workspace/cairn/issues/1",
            issueNumber: 1,
          },
        };
      },
    },
  });

  await openMenuAndSheet(app);
  await app.type("feedback-message", "Draft closed before response");
  await app.press("feedback-sheet-confirm");
  await app.waitUntil(() => sentCount === 1);
  await app.press("feedback-sheet-cancel");
  await app.waitUntil(() => app.count("feedback-sheet") === 0);
  await pause(1600);

  await openMenuAndSheet(app);
  expect(app.shows("feedback-settled")).toBe(false);
  expect(app.shows("feedback-sheet-error")).toBe(false);
  expect(app.value("feedback-message")).toBe("");
});

test("editing draft after 422 rejection mints a fresh reportId and settles as sent", async () => {
  const bodies: Array<{ reportId?: string; message?: string }> = [];
  const app = await open("./App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: SIGNED_IN,
    network: {
      ...NETWORK,
      "POST *api/feedback": (req) => {
        const body = (typeof req.body === "string" ? JSON.parse(req.body) : {}) as (typeof bodies)[number];
        bodies.push(body);
        if (bodies.length === 1) {
          return {
            status: 422,
            body: { error: "relay rejected report (HTTP 413)", reportId: body.reportId, status: "rejected" },
          };
        }
        return {
          status: 201,
          body: {
            ok: true,
            id: "cairn-workspace/cairn#4323",
            reportId: body.reportId,
            status: "sent",
            issueUrl: "https://github.com/cairn-workspace/cairn/issues/4323",
            issueNumber: 4323,
          },
        };
      },
    },
  });

  await openMenuAndSheet(app);
  await app.type("feedback-message", "First broken wording");
  await app.press("feedback-sheet-confirm");
  await app.waitFor("feedback-sheet-error");
  expect(bodies.length).toBe(1);

  await app.type("feedback-message", " plus more context");
  const editedText = (app.value("feedback-message") ?? "").trim();
  expect(editedText).not.toBe("First broken wording");
  expect(editedText.length).toBeGreaterThan(0);
  await app.press("feedback-sheet-confirm");

  await app.waitFor("feedback-settled", { timeout: 15000 });
  expect(bodies.length).toBe(2);
  expect(bodies[1]?.reportId).not.toBe(bodies[0]?.reportId);
  expect(bodies[1]?.message).toBe(editedText);
  expect(app.shows("feedback-view-issue")).toBe(true);
});
