import { expect, test } from "nsh/test";
import { notificationBanner, notificationTarget } from "../src/lib/notification-banner";

const record = {
  id: "n1",
  type: "build_review",
  entityId: "todo-9",
  entityRef: { title: "修复登录页", projectId: "p1", seqNum: 3 },
  agent: { name: "Coordinator", avatarUrl: null },
  snippet: "**改好了**，见 [提交](https://example.com)",
  notice: null,
};

test("a server notification record becomes a banner that names the task and opens it", () => {
  const banner = notificationBanner(record);
  expect(banner).toEqual({
    id: "cairn:todo:todo-9",
    title: "修复登录页",
    body: "改动等你验收：改好了，见 提交",
  });
  expect(notificationTarget(banner!.id)).toEqual({ kind: "todo", id: "todo-9" });
});

test("a Coordinator message opens its conversation, and unread marks stay quiet", () => {
  expect(notificationBanner({ ...record, type: "chief_message", entityId: "c-1", snippet: "你好" })).toEqual({
    id: "cairn:thread:c-1",
    title: "修复登录页",
    body: "你好",
  });
  expect(notificationBanner({ ...record, type: "marked_unread" })).toBe(null);
  expect(notificationTarget("cairn-123")).toBe(null);
});
