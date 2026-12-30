import { expect, test } from "nsh/test";
import {
  classifyFeedbackAttachmentKind,
  formatFeedbackAttachmentSize,
  readClipboardFeedbackImage,
  toFeedbackAttachmentPayload,
  validateFeedbackFile,
} from "../../src/features/shell/feedback-attachments";

test("classifies image, video, and general file kinds accurately", () => {
  expect(classifyFeedbackAttachmentKind("shot.png", "image/png")).toBe("image");
  expect(classifyFeedbackAttachmentKind("repro.mp4", "video/mp4")).toBe("video");
  expect(classifyFeedbackAttachmentKind("capture.mov", "application/octet-stream")).toBe("video");
  expect(classifyFeedbackAttachmentKind("trace.log", "text/plain")).toBe("file");
});

test("validates file count, type, single-file size, and total size limits", () => {
  expect(validateFeedbackFile({ name: "shot.png", type: "image/png", size: 4096 }, [])).toEqual({
    ok: true,
    mimeType: "image/png",
    kind: "image",
  });

  expect(validateFeedbackFile({ name: "malware.exe", type: "application/octet-stream", size: 128 }, [])).toEqual({
    ok: false,
    errorKey: "feedback.errAttachmentType",
  });

  expect(
    validateFeedbackFile({ name: "huge.mp4", type: "video/mp4", size: 10 * 1024 * 1024 + 1 }, []),
  ).toEqual({
    ok: false,
    errorKey: "feedback.errAttachmentSize",
  });

  const five = Array.from({ length: 5 }, (_, i) => ({
    localId: `a-${i}`,
    attachmentId: `att_${i}`,
    fileName: `f${i}.png`,
    mimeType: "image/png",
    sizeBytes: 1024,
    kind: "image" as const,
    uploading: false,
  }));
  expect(validateFeedbackFile({ name: "sixth.png", type: "image/png", size: 512 }, five)).toEqual({
    ok: false,
    errorKey: "feedback.errAttachmentCount",
  });

  const nearTotal = Array.from({ length: 3 }, (_, i) => ({
    localId: `v-${i}`,
    attachmentId: `att_v_${i}`,
    fileName: `v${i}.mp4`,
    mimeType: "video/mp4",
    sizeBytes: 8 * 1024 * 1024,
    kind: "video" as const,
    uploading: false,
  }));
  expect(
    validateFeedbackFile({ name: "v3.mp4", type: "video/mp4", size: 2 * 1024 * 1024 }, nearTotal),
  ).toEqual({
    ok: false,
    errorKey: "feedback.errAttachmentSize",
  });
});

test("readClipboardFeedbackImage ignores text clipboard and returns image File when image is present", async () => {
  const textFirst = await readClipboardFeedbackImage({
    readText: async () => "copied text",
    readImage: async () => ({ mime: "image/png", data: new Uint8Array([1, 2, 3]) }),
  });
  expect(textFirst).toBeNull();

  const imgFile = await readClipboardFeedbackImage({
    readText: async () => "",
    readImage: async () => ({ mime: "image/png", data: new Uint8Array([137, 80, 78, 71]) }),
  });
  expect(imgFile).not.toBeNull();
  expect(imgFile?.type).toBe("image/png");
  expect(imgFile?.size).toBe(4);
});

test("formats attachment sizes and builds ready-only payload", () => {
  expect(formatFeedbackAttachmentSize(512)).toBe("512 B");
  expect(formatFeedbackAttachmentSize(4096)).toBe("4 KB");
  expect(formatFeedbackAttachmentSize(2 * 1024 * 1024)).toBe("2.0 MB");

  const payload = toFeedbackAttachmentPayload([
    {
      localId: "a1",
      attachmentId: "att_1",
      fileName: "shot.png",
      mimeType: "image/png",
      sizeBytes: 1024,
      kind: "image",
      uploading: false,
    },
    {
      localId: "a2",
      fileName: "pending.mp4",
      mimeType: "video/mp4",
      sizeBytes: 2048,
      kind: "video",
      uploading: true,
    },
  ]);
  expect(payload).toEqual([
    {
      attachmentId: "att_1",
      fileName: "shot.png",
      mimeType: "image/png",
      sizeBytes: 1024,
      kind: "image",
    },
  ]);
});
