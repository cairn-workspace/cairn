import { expect, test } from "nsh/test";
import { createScopedComposer } from "../src/lib/use-scoped-composer";
import {
  clearAllPendingAttachments,
  MAIN_ATTACHMENT_SCOPE,
  pendingAttachmentsFor,
  prepareScopedAttachmentsForSend,
  setPendingAttachmentsFor,
  taskAttachmentScope,
} from "../src/store/app-store/state";
import { removePendingAttachment } from "../src/store/app-store/session-attachments";

test("scoped attachments isolate Coordinator and sibling Worker tabs and support attachment-only send", () => {
  clearAllPendingAttachments();
  const scopeMain = MAIN_ATTACHMENT_SCOPE;
  const scopeA = taskAttachmentScope("t1");
  const scopeB = taskAttachmentScope("t2");

  const compMain = createScopedComposer({ scope: () => scopeMain });
  const compA = createScopedComposer({ scope: () => scopeA });
  const compB = createScopedComposer({ scope: () => scopeB });

  setPendingAttachmentsFor(scopeMain, [
    { id: "m-1", fileName: "coord.png", mimeType: "image/png", sizeBytes: 120, uploading: false, token: "[attachment:m-1]" },
  ]);
  expect(compMain.attachmentsCount()).toBe(1);
  expect(compMain.canSend("")).toBe(true);
  expect(compA.attachmentsCount()).toBe(0);
  expect(compA.canSend("")).toBe(false);
  expect(compB.attachmentsCount()).toBe(0);
  expect(compB.canSend("")).toBe(false);

  setPendingAttachmentsFor(scopeA, [
    { id: "a-1", fileName: "worker-a.png", mimeType: "image/png", sizeBytes: 240, uploading: false, token: "[attachment:a-1]" },
  ]);
  setPendingAttachmentsFor(scopeB, [
    { id: "b-1", fileName: "worker-b.txt", mimeType: "text/plain", sizeBytes: 64, uploading: false, token: "[attachment:b-1]" },
  ]);

  expect(compA.attachments().map((f) => f.id)).toEqual(["a-1"]);
  expect(compB.attachments().map((f) => f.id)).toEqual(["b-1"]);
  expect(compMain.attachments().map((f) => f.id)).toEqual(["m-1"]);

  const preparedA = prepareScopedAttachmentsForSend(scopeA, "");
  expect(preparedA.ok).toBe(true);
  if (preparedA.ok) {
    expect(preparedA.content).toBe("[attachment:a-1]");
    expect(pendingAttachmentsFor(scopeA)).toHaveLength(0);
    expect(pendingAttachmentsFor(scopeMain)).toHaveLength(1);
    expect(pendingAttachmentsFor(scopeB)).toHaveLength(1);
    preparedA.restore();
    expect(pendingAttachmentsFor(scopeA).map((f) => f.id)).toEqual(["a-1"]);
  }

  removePendingAttachment("a-1", scopeA);
  expect(pendingAttachmentsFor(scopeA)).toHaveLength(0);
  expect(pendingAttachmentsFor(scopeMain)).toHaveLength(1);
  expect(pendingAttachmentsFor(scopeB)).toHaveLength(1);

  clearAllPendingAttachments();
});
