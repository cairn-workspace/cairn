import { unlink, writeFile } from "fs/promises";
import { homedir } from "os";
import { deflateSync } from "zlib";
import { expect, test } from "nsh/test";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";
import { t } from "../../src/i18n";
import { assertZeroLayoutShift, captureLayoutSnapshot } from "../assert-layout-stability";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c ^= bytes[i]!;
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head, data])), 0);
  return Buffer.concat([len, head, data, crc]);
}

function makeDemoScreenshotPng(width = 96, height = 64): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + width * 4);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const i = row + 1 + x * 4;
      let r = 244;
      let g = 245;
      let b = 248;
      if (y < 10) {
        r = 228; g = 232; b = 238;
        if (x >= 6 && x <= 10 && y >= 3 && y <= 7) { r = 239; g = 96; b = 88; }
        else if (x >= 14 && x <= 18 && y >= 3 && y <= 7) { r = 245; g = 189; b = 68; }
        else if (x >= 22 && x <= 26 && y >= 3 && y <= 7) { r = 74; g = 197; b = 94; }
      } else if (x < 24) {
        r = 235; g = 238; b = 244;
        if (y >= 18 && y <= 24 && x >= 4 && x <= 20) { r = 45; g = 108; b = 223; }
      } else if (x >= 32 && x <= 86 && y >= 18 && y <= 34) {
        r = 255; g = 255; b = 255;
      } else if (x >= 32 && x <= 74 && y >= 40 && y <= 54) {
        r = 56; g = 152; b = 132;
      }
      raw[i] = r;
      raw[i + 1] = g;
      raw[i + 2] = b;
      raw[i + 3] = 255;
    }
  }
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return new Uint8Array(
    Buffer.concat([
      sig,
      pngChunk("IHDR", ihdr),
      pngChunk("IDAT", deflateSync(raw)),
      pngChunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

const DEMO_PNG = makeDemoScreenshotPng();

async function openFeedbackSheet(app: Awaited<ReturnType<typeof open>>) {
  await app.waitFor("open-settings-btn");
  await app.press("open-settings-btn");
  await app.waitFor("account-menu-feedback");
  await app.press("account-menu-feedback");
  await app.waitFor("feedback-sheet");
}

test("FeedbackSheet optimistic upload spinner, real thumbnail, native sanitized logs preview, and submit (#8451)", async () => {
  const home = homedir();
  const pngPath = `${home}/cairn-fb-8451-screenshot.png`;
  const mp4Path = `${home}/cairn-fb-8451-repro.mp4`;
  await writeFile(pngPath, DEMO_PNG);
  await writeFile(mp4Path, new Uint8Array(4096));

  try {
    let grantSeq = 0;
    const bodies: Array<{
      reportId?: string;
      message?: string;
      includeLogs?: boolean;
      clientLogs?: string;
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
        "GET *api/feedback/logs": {
          status: 200,
          body: {
            sanitized: true,
            logs: [
              "--- server.log ---",
              "14:21:08 INFO [ui] switched project tab cairn -> docs",
              "14:21:09 WARN [draft] path=/Users/~/workspace/cairn/apps/nsh",
              "14:21:09 INFO [auth] user=[REDACTED_EMAIL] token=[REDACTED]",
              "14:21:10 INFO [sync] sse reconnected in 84ms (branch=cairn/task-36JC8n9_VfeqtJPQFjHX_)",
            ].join("\n"),
          },
        },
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
        "POST *api/uploads/upload": () => ({ status: 201, delay: 900, body: { ok: true } }),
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
      siblingTestIds: ["feedback-message", "feedback-attachments-bar"],
      actionButtonTestIds: ["feedback-sheet-confirm", "feedback-sheet-cancel"],
    };
    const idleSnap = captureLayoutSnapshot(app, layoutOpts);
    await captureStep(sheetWin, "01-feedback-empty", { label: "空反馈表单" });

    await app.type("feedback-message", "Sidebar flicker when switching project tabs");
    await app.dropFiles("feedback-dropzone", [`file://${pngPath}`, `file://${mp4Path}`]);
    await app.waitFor("feedback-attachment-fbatt-1");
    await app.waitFor("feedback-attachment-fbatt-2");
    await app.waitFor("feedback-attachment-uploading-fbatt-1");
    assertZeroLayoutShift(idleSnap, captureLayoutSnapshot(app, layoutOpts), 0);
    await captureStep(sheetWin, "02-feedback-uploading", { label: "乐观上传加载态" });

    await app.waitUntil(() => !app.shows("feedback-attachment-uploading-fbatt-1"));
    await app.waitUntil(() => !app.shows("feedback-attachment-uploading-fbatt-2"));
    expect(app.shows("feedback-sheet-error")).toBe(false);
    assertZeroLayoutShift(idleSnap, captureLayoutSnapshot(app, layoutOpts), 0);
    await captureStep(sheetWin, "03-feedback-attached-ready", { label: "附件上传完成态" });

    await app.press("feedback-attachment-remove-fbatt-2");
    await app.waitUntil(() => !app.shows("feedback-attachment-fbatt-2"));

    await app.keyboard.press("mod+enter");
    await app.waitFor("feedback-preview");
    await app.waitFor("feedback-preview-logs");
    expect(app.shows("feedback-preview-logs-redacted")).toBe(true);
    expect(app.texts().some((line) => line.includes(t("feedback.logsRedactedNote")))).toBe(true);
    expect(bodies).toHaveLength(0);
    await captureStep(sheetWin, "04-feedback-preview", { label: "预览态（含原生脱敏日志）" });

    await app.press("feedback-sheet-confirm");
    await app.waitFor("feedback-settled", { timeout: 15000 });
    await captureStep(sheetWin, "05-feedback-submitted", { label: "提交成功态" });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.includeLogs).toBe(true);
    expect(bodies[0]?.clientLogs).toContain("[REDACTED_EMAIL]");
    expect(bodies[0]?.attachments).toHaveLength(1);
    expect(bodies[0]?.attachments?.[0]?.fileName).toBe("cairn-fb-8451-screenshot.png");
  } finally {
    await unlink(pngPath).catch(() => undefined);
    await unlink(mp4Path).catch(() => undefined);
  }
});
