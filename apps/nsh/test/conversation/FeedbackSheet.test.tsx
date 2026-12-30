import { expect, test } from "nsh/test";
import process from "process";
import nshConfig from "../../nsh.json";
import { t } from "../../src/i18n";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";
import { assertZeroLayoutShift, captureLayoutSnapshot } from "../assert-layout-stability";
import { open } from "../open-app";

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function openMenuAndSheet(app: Awaited<ReturnType<typeof open>>) {
  await app.waitFor("open-settings-btn");
  await app.press("open-settings-btn");
  await app.waitFor("account-menu-feedback");
  await app.press("account-menu-feedback");
  await app.waitFor("feedback-sheet");
}

test("feedback sheet submits through account menu with busy guard and settles with issue link", async () => {
  const bodies: Array<{ reportId?: string; message?: string; includeLogs?: boolean; route?: string }> = [];
  const app = await open("../../App.tsx", {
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
  expect(
    app.texts().some((line) => line.includes("只在你点击提交后发送") || line.includes("Sent only when you press Submit")),
  ).toBe(false);
  expect(
    app.texts().some((line) => line.includes("自动脱敏并截断") || line.includes("Automatically redacted and bounded")),
  ).toBe(false);
  const layoutOpts = {
    siblingTestIds: ["feedback-message", "feedback-include-logs"],
    actionButtonTestIds: ["feedback-sheet-confirm", "feedback-sheet-cancel"],
  };
  const formIdleSnap = captureLayoutSnapshot(app, layoutOpts);
  const idleConfirmY = app.layout("feedback-sheet-confirm")!.y;

  await app.type("feedback-message", "Windows MCP helper failed to start");
  expect(app.enabled("feedback-sheet-confirm")).toBe(true);
  assertZeroLayoutShift(formIdleSnap, captureLayoutSnapshot(app, layoutOpts), 0);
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
  expect(bodies[0]?.route).toContain("Cairn");
  expect(bodies[0]?.route).toContain("macOS");
  expect(bodies[0]?.route).toContain("Stable");
  expect(app.shows("feedback-settled")).toBe(false);
  assertZeroLayoutShift(formIdleSnap, captureLayoutSnapshot(app, layoutOpts), 0);

  await app.waitFor("feedback-settled", { timeout: 15000 });
  expect(app.shows("feedback-view-issue")).toBe(true);
  expect(app.shows("feedback-sheet-cancel")).toBe(false);
  const settledConfirmY = app.layout("feedback-sheet-confirm")!.y;
  console.log(`SETTLED_CONFIRM_DELTA_Y=${Math.abs(settledConfirmY - idleConfirmY)}`);
  expect(Math.abs(settledConfirmY - idleConfirmY)).toBeLessThanOrEqual(1);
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
  const app = await open("../../App.tsx", {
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
            body: {
              error: "relay rejected report (HTTP 413)",
              code: "payload_too_large",
              reportId: body.reportId,
              status: "rejected",
            },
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
  const idleSnap = captureLayoutSnapshot(app, {
    siblingTestIds: ["feedback-message", "feedback-include-logs"],
    actionButtonTestIds: ["feedback-sheet-confirm", "feedback-sheet-cancel"],
  });
  const idleConfirm = app.layout("feedback-sheet-confirm")!;
  await app.press("feedback-sheet-confirm");

  await app.waitFor("feedback-sheet-error");
  assertZeroLayoutShift(idleSnap, captureLayoutSnapshot(app, {
    siblingTestIds: ["feedback-message", "feedback-include-logs"],
    actionButtonTestIds: ["feedback-sheet-confirm", "feedback-sheet-cancel"],
  }), 0);
  const errorConfirm = app.layout("feedback-sheet-confirm")!;
  expect(Math.abs(errorConfirm.y - idleConfirm.y)).toBeLessThanOrEqual(0);
  expect(Math.abs(errorConfirm.width - idleConfirm.width)).toBeLessThanOrEqual(0);
  expect(app.shows("feedback-settled")).toBe(false);
  expect(app.value("feedback-message")).toBe("Keep my draft safe");
  expect(app.texts().some((line) => line.includes("HTTP 413") || line.includes("relay rejected report"))).toBe(false);
  expect(app.texts().some((line) => line.includes(t("feedback.errTooLarge")))).toBe(true);

  await app.press("feedback-sheet-confirm");
  await app.waitFor("feedback-settled", { timeout: 15000 });
  expect(Math.abs(app.layout("feedback-sheet-confirm")!.y - idleConfirm.y)).toBeLessThanOrEqual(1);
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
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: SIGNED_IN,
    network: {
      ...NETWORK,
      "POST *api/feedback": {
        status: 422,
        body: { error: "relay rejected report (HTTP 400)", code: "rejected", status: "rejected" },
      },
    },
  });

  await openMenuAndSheet(app);
  await app.type("feedback-message", "Keep after dismiss");
  await app.press("feedback-sheet-confirm");
  await app.waitFor("feedback-sheet-error");
  expect(app.texts().some((line) => line.includes("HTTP 400") || line.includes("relay rejected report"))).toBe(false);
  expect(app.texts().some((line) => line.includes(t("feedback.errRejected")))).toBe(true);
  await app.press("feedback-sheet-error-dismiss");
  await app.waitUntil(() => !app.shows("feedback-sheet-error"));
  expect(app.value("feedback-message")).toBe("Keep after dismiss");
  expect(app.enabled("feedback-sheet-confirm")).toBe(true);
});

test("closing mid-flight ignores stale completion and next open starts clean", async () => {
  let sentCount = 0;
  const app = await open("../../App.tsx", {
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
  const app = await open("../../App.tsx", {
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
            body: {
              error: "relay rejected report (HTTP 413)",
              code: "payload_too_large",
              reportId: body.reportId,
              status: "rejected",
            },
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

test("transient 5xx probes outbox status and settles as queued instead of showing raw error", async () => {
  let postCount = 0;
  const statusUrls: string[] = [];
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: SIGNED_IN,
    network: {
      ...NETWORK,
      "POST *api/feedback": () => {
        postCount += 1;
        return { status: 503, body: { error: "relay unavailable upstream" } };
      },
      "GET *api/feedback/*": (req) => {
        statusUrls.push(String(req.url ?? ""));
        return {
          status: 200,
          body: {
            reportId: "probe-1",
            status: "queued",
            issueUrl: null,
            issueNumber: null,
            attempts: 1,
            nextAttemptAt: Date.now() + 5000,
            lastError: "relay HTTP 503",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        };
      },
    },
  });

  await openMenuAndSheet(app);
  await app.type("feedback-message", "Transient server 503 after saving to outbox");
  const beforeY = app.layout("feedback-sheet-confirm")!.y;
  await app.press("feedback-sheet-confirm");
  await app.waitFor("feedback-settled", { timeout: 15000 });
  expect(postCount).toBe(1);
  expect(statusUrls.length).toBe(1);
  expect(statusUrls[0]).toContain("/api/feedback/");
  expect(app.shows("feedback-sheet-error")).toBe(false);
  expect(app.texts().some((line) => line.includes("relay unavailable upstream"))).toBe(false);
  expect(app.texts().some((line) => line.includes(t("feedback.queuedTitle")))).toBe(true);
  expect(Math.abs(app.layout("feedback-sheet-confirm")!.y - beforeY)).toBeLessThanOrEqual(1);
});

test("Windows shows the submitted desktop environment even without logs", async () => {
  const reports: Array<{ route?: string; includeLogs: boolean; message: string }> = [];
  const app = await open("../../App.tsx", {
    platform: "windows",
    width: 980,
    height: 690,
    colorScheme: "light",
    storage: SIGNED_IN,
    network: {
      ...NETWORK,
      "POST *api/feedback": (req) => {
        reports.push(JSON.parse(String(req.body)));
        return { status: 201, body: { ok: true, status: "queued" } };
      },
    },
  });
  await openMenuAndSheet(app);
  expect(reports.length).toBe(0);
  const context = app.texts().find((line) => line.includes("Windows") && line.includes("Cairn"));
  expect(context).toContain(`Cairn Stable ${nshConfig.version}`);
  expect(context).toContain(process.arch);
  await app.press("feedback-include-logs");
  await app.type("feedback-message", "Opening a task is slow");
  await app.press("feedback-sheet-confirm");
  await app.waitFor("feedback-settled");
  expect(reports.length).toBe(1);
  expect(reports[0]?.route).toBe(context);
  expect(reports[0]?.includeLogs).toBe(false);
  expect(reports[0]?.message).toBe("Opening a task is slow");
  expect(reports[0]?.route?.includes("undefined")).toBe(false);
});

test("mod+enter submits feedback while the multiline message input is focused (#8214)", async () => {
  const bodies: Array<{ reportId?: string; message?: string; includeLogs?: boolean }> = [];
  const app = await open("../../App.tsx", {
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
          body: {
            ok: true,
            id: "cairn-workspace/cairn#8214",
            reportId: body.reportId,
            status: "sent",
            issueUrl: "https://github.com/cairn-workspace/cairn/issues/8214",
            issueNumber: 8214,
          },
        };
      },
    },
  });

  await openMenuAndSheet(app);
  await app.type("feedback-message", "Shortcut submit test from focused multiline input");
  await app.keyboard.press("mod+enter");
  await app.waitFor("feedback-settled", { timeout: 15000 });
  expect(bodies.length).toBe(1);
  expect(bodies[0]?.message).toBe("Shortcut submit test from focused multiline input");
});

test("account menu exposes feedback entry next to docs and release notes in en-US and zh-CN, and opening a draft never submits (#7935)", async () => {
  for (const scenario of [
    { language: "en-US", feedbackLabel: "Feedback" },
    { language: "zh-CN", feedbackLabel: "意见反馈" },
  ] as const) {
    let submitCalls = 0;
    const app = await open("../../App.tsx", {
      platform: "macos",
      colorScheme: "light",
      width: 1280,
      height: 820,
      localeSettings: { languages: [scenario.language] },
      storage: SIGNED_IN,
      network: {
        ...NETWORK,
        "POST *api/feedback": () => {
          submitCalls += 1;
          return { status: 201, body: { ok: true, id: "unexpected", reportId: "unexpected", status: "sent" } };
        },
      },
    });

    await app.waitFor("open-settings-btn");
    await app.press("open-settings-btn");
    await app.waitFor("account-menu-docs");
    await app.waitFor("account-menu-feedback");
    await app.waitFor("account-menu-changelog");

    const docsY = app.layout("account-menu-docs")!.y;
    const feedbackY = app.layout("account-menu-feedback")!.y;
    const changelogY = app.layout("account-menu-changelog")!.y;
    expect(docsY < feedbackY).toBe(true);
    expect(feedbackY < changelogY).toBe(true);
    expect(app.texts().some((line) => line.includes(scenario.feedbackLabel))).toBe(true);

    await app.press("account-menu-feedback");
    await app.waitFor("feedback-sheet");
    expect(app.texts().some((line) => line.includes(nshConfig.version))).toBe(true);
    await app.type("feedback-message", "Draft only, do not submit");
    await app.nativeEvent("feedback-include-logs", "change", { checked: false });
    await app.press("feedback-sheet-cancel");
    await app.waitUntil(() => !app.shows("feedback-sheet"));

    expect(submitCalls).toBe(0);
  }
});


const TINY_PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  ),
);

test("supports picking screenshots and videos, preview chips, removal, inline validation, and submitting attachments with zero layout shift", async () => {
  let grantSeq = 0;
  const bodies: Array<{
    reportId?: string;
    message?: string;
    attachments?: Array<{ attachmentId?: string; fileName: string; mimeType: string; sizeBytes: number; kind: string }>;
  }> = [];

  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: SIGNED_IN,
    network: {
      ...NETWORK,
      "POST *api/uploads/grant": (req) => {
        grantSeq += 1;
        const body = (typeof req.body === "string" ? JSON.parse(req.body) : {}) as { fileName?: string };
        const ext = (body.fileName ?? "bin").split(".").pop() || "bin";
        return {
          status: 200,
          body: {
            uploadUrl: "/api/uploads",
            grant: `grant-${grantSeq}`,
            key: `team/att_${grantSeq}.${ext}`,
            attachmentId: `att_${grantSeq}`,
          },
        };
      },
      "POST *api/uploads/upload": () => ({ status: 201, body: { ok: true } }),
      "POST *api/feedback": (req) => {
        const body = (typeof req.body === "string" ? JSON.parse(req.body) : {}) as (typeof bodies)[number];
        bodies.push(body);
        return {
          status: 201,
          body: {
            ok: true,
            id: "cairn-workspace/cairn#8451",
            reportId: body.reportId,
            status: "sent",
            issueUrl: "https://github.com/cairn-workspace/cairn/issues/8451",
            issueNumber: 8451,
          },
        };
      },
    },
  });

  await openMenuAndSheet(app);
  const layoutOpts = {
    siblingTestIds: ["feedback-message", "feedback-attachments-bar", "feedback-include-logs"],
    actionButtonTestIds: ["feedback-sheet-confirm", "feedback-sheet-cancel"],
  };
  const idleSnap = captureLayoutSnapshot(app, layoutOpts);
  expect(app.shows("feedback-attach-btn")).toBe(true);
  expect(app.shows("feedback-attach-hint")).toBe(true);

  await app.type("feedback-message", "Feedback with attached screenshot and clip");
  app.onPick(() => [
    { name: "capture.png", data: TINY_PNG },
    { name: "repro.mp4", data: new Uint8Array(2048) },
  ]);
  await app.press("feedback-attach-btn");
  await app.waitFor("feedback-attachment-fbatt-1");
  await app.waitFor("feedback-attachment-fbatt-2");
  await app.waitUntil(() => app.enabled("feedback-sheet-confirm"));
  assertZeroLayoutShift(idleSnap, captureLayoutSnapshot(app, layoutOpts), 0);

  app.onPick(() => [{ name: "blocked.exe", data: new Uint8Array([0x4d, 0x5a]) }]);
  await app.press("feedback-attach-btn");
  await app.waitFor("feedback-sheet-error");
  expect(app.texts().some((line) => line.includes(t("feedback.errAttachmentType")))).toBe(true);
  assertZeroLayoutShift(idleSnap, captureLayoutSnapshot(app, layoutOpts), 0);
  await app.press("feedback-sheet-error-dismiss");
  await app.waitUntil(() => !app.shows("feedback-sheet-error"));

  await app.press("feedback-attachment-remove-fbatt-2");
  await app.waitUntil(() => !app.shows("feedback-attachment-fbatt-2"));
  expect(app.shows("feedback-attachment-fbatt-1")).toBe(true);

  await app.press("feedback-sheet-confirm");
  await app.waitFor("feedback-settled", { timeout: 15000 });
  expect(bodies).toHaveLength(1);
  expect(bodies[0]?.attachments).toEqual([
    {
      attachmentId: "att_1",
      fileName: "capture.png",
      mimeType: "image/png",
      sizeBytes: TINY_PNG.byteLength,
      kind: "image",
    },
  ]);
});

test("shows inline upload error without losing draft when attachment upload fails", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: SIGNED_IN,
    network: {
      ...NETWORK,
      "POST *api/uploads/grant": () => ({
        status: 500,
        body: { error: "disk full" },
      }),
    },
  });

  await openMenuAndSheet(app);
  await app.type("feedback-message", "Draft must survive upload error");
  const layoutOpts = {
    siblingTestIds: ["feedback-message", "feedback-attachments-bar", "feedback-include-logs"],
    actionButtonTestIds: ["feedback-sheet-confirm", "feedback-sheet-cancel"],
  };
  const idleSnap = captureLayoutSnapshot(app, layoutOpts);

  app.onPick(() => [{ name: "broken.png", data: TINY_PNG }]);
  await app.press("feedback-attach-btn");
  await app.waitFor("feedback-sheet-error");
  expect(app.texts().some((line) => line.includes(t("feedback.errAttachmentUpload")))).toBe(true);
  expect(app.value("feedback-message")).toBe("Draft must survive upload error");
  assertZeroLayoutShift(idleSnap, captureLayoutSnapshot(app, layoutOpts), 0);
});

