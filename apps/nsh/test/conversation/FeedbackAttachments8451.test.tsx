import { unlink, writeFile } from "fs/promises";
import { homedir } from "os";
import { expect, test } from "nsh/test";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";
import { t } from "../../src/i18n";
import { assertZeroLayoutShift, captureLayoutSnapshot } from "../assert-layout-stability";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";

const TINY_PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  ),
);

async function openFeedbackSheet(app: Awaited<ReturnType<typeof open>>) {
  await app.waitFor("open-settings-btn");
  await app.press("open-settings-btn");
  await app.waitFor("account-menu-feedback");
  await app.press("account-menu-feedback");
  await app.waitFor("feedback-sheet");
}

test("FeedbackSheet minimal compose, + attachment button, Command+Return preview, and submit flow (#8451)", async () => {
  const home = homedir();
  const pngPath = `${home}/cairn-fb-8451-screenshot.png`;
  const mp4Path = `${home}/cairn-fb-8451-repro.mp4`;
  const failPath = `${home}/cairn-fb-8451-failed.png`;
  await writeFile(pngPath, TINY_PNG);
  await writeFile(mp4Path, new Uint8Array(4096));
  await writeFile(failPath, TINY_PNG);

  try {
    let grantSeq = 0;
    let failUploads = false;
    const bodies: Array<{
      reportId?: string;
      message?: string;
      includeLogs?: boolean;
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
          if (failUploads) return { status: 500, body: { error: "disk full" } };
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

    await openFeedbackSheet(app);
    const sheetWin = app.windowIds().includes("feedback-sheet") ? app.window("feedback-sheet") : app;
    const layoutOpts = {
      siblingTestIds: ["feedback-dropzone"],
      actionButtonTestIds: ["feedback-sheet-confirm", "feedback-sheet-cancel"],
    };
    const idleSnap = captureLayoutSnapshot(app, layoutOpts);
    await captureStep(sheetWin, "01-feedback-empty", { label: "极简空态 + 纯加号按钮", settleFrames: 4 });

    await app.type("feedback-message", "Sidebar flicker when switching project tabs");
    await app.dropFiles("feedback-dropzone", [`file://${pngPath}`, `file://${mp4Path}`]);
    await app.waitFor("feedback-attachment-fbatt-1");
    await app.waitFor("feedback-attachment-fbatt-2");
    await app.waitUntil(() => app.enabled("feedback-sheet-confirm"));
    assertZeroLayoutShift(idleSnap, captureLayoutSnapshot(app, layoutOpts), 0);
    await captureStep(sheetWin, "02-feedback-attached-preview", { label: "已添加截图与视频附件", settleFrames: 4 });

    failUploads = true;
    await app.dropFiles("feedback-dropzone", [`file://${failPath}`]);
    await app.waitFor("feedback-sheet-error");
    expect(app.texts().some((line) => line.includes(t("feedback.errAttachmentUpload")))).toBe(true);
    assertZeroLayoutShift(idleSnap, captureLayoutSnapshot(app, layoutOpts), 0);
    await captureStep(sheetWin, "03-feedback-upload-error", { label: "附件上传失败内联提示", settleFrames: 4 });
    await app.press("feedback-sheet-error-dismiss");
    await app.waitUntil(() => !app.shows("feedback-sheet-error"));

    await app.press("feedback-attachment-remove-fbatt-2");
    await app.waitUntil(() => !app.shows("feedback-attachment-fbatt-2"));

    // Command+Return opens preview before submitting.
    await app.keyboard.press("mod+enter");
    await app.waitFor("feedback-preview");
    expect(bodies).toHaveLength(0);
    await captureStep(sheetWin, "04-feedback-preview", { label: "⌘↩ 先预览确认（含正文、附件、环境与日志）", settleFrames: 4 });

    // Back preserves draft and attachments.
    await app.press("feedback-preview-back");
    await app.waitFor("feedback-message");
    expect(app.value("feedback-message")).toBe("Sidebar flicker when switching project tabs");

    // Re-enter preview and submit.
    await app.keyboard.press("mod+enter");
    await app.waitFor("feedback-preview");
    await app.keyboard.press("mod+enter");
    await app.waitFor("feedback-settled", { timeout: 15000 });
    await captureStep(sheetWin, "05-feedback-submitted", { label: "提交成功确认", settleFrames: 4 });

    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.includeLogs).toBe(true);
    expect(bodies[0]?.attachments).toHaveLength(1);
    expect(bodies[0]?.attachments?.[0]?.fileName).toBe("cairn-fb-8451-screenshot.png");
  } finally {
    await unlink(pngPath).catch(() => undefined);
    await unlink(mp4Path).catch(() => undefined);
    await unlink(failPath).catch(() => undefined);
  }
});
