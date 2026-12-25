import { expect, test } from "nsh/test";
import { deliverNativeNotification, extractNotificationDelivery, notificationBanner, notificationTarget, shouldHandleNotificationDelivery } from "../src/lib/notification-banner";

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

test("extractNotificationDelivery parses id and targetClientId and filters non-matching clients", () => {
  expect(extractNotificationDelivery({ type: "notification", delivery: { id: "d-1", targetClientId: "mac-a" } })).toEqual({
    id: "d-1",
    targetClientId: "mac-a",
  });
  expect(extractNotificationDelivery({ type: "notification" })).toBe(null);
  expect(shouldHandleNotificationDelivery({ id: "d-1", targetClientId: "mac-a" }, "mac-a")).toBe(true);
  expect(shouldHandleNotificationDelivery({ id: "d-1", targetClientId: "mac-a" }, "mac-b")).toBe(false);
  expect(shouldHandleNotificationDelivery({ id: "d-1", targetClientId: null }, "mac-b")).toBe(true);
});

test("deliverNativeNotification reports delivery-failed when show rejects or notifications are disabled", async () => {
  const reported: Array<[string, string]> = [];
  let permRefreshed = 0;

  const failedShow = await deliverNativeNotification({
    record,
    delivery: { id: "deliv-1", targetClientId: "mac-a" },
    clientId: "mac-a",
    isAvailable: true,
    backgroundEnabled: true,
    isWatching: () => false,
    show: async () => {
      throw new Error("denied");
    },
    onShowError: () => {
      permRefreshed += 1;
    },
    reportDeliveryFailed: async (entityId, deliveryId) => {
      reported.push([entityId, deliveryId]);
    },
  });
  expect(failedShow).toBe("delivery-failed");
  expect(permRefreshed).toBe(1);
  expect(reported).toEqual([["todo-9", "deliv-1"]]);

  const disabledOutcome = await deliverNativeNotification({
    record,
    delivery: { id: "deliv-2", targetClientId: "mac-a" },
    clientId: "mac-a",
    isAvailable: true,
    backgroundEnabled: false,
    isWatching: () => false,
    show: async () => undefined,
    reportDeliveryFailed: async (entityId, deliveryId) => {
      reported.push([entityId, deliveryId]);
    },
  });
  expect(disabledOutcome).toBe("delivery-failed");
  expect(reported).toEqual([
    ["todo-9", "deliv-1"],
    ["todo-9", "deliv-2"],
  ]);
});

test("deliverNativeNotification skips reporting when watching, delivered, or targeted at another client", async () => {
  const reported: Array<[string, string]> = [];
  const shown: string[] = [];

  expect(
    await deliverNativeNotification({
      record,
      delivery: { id: "deliv-3", targetClientId: "mac-other" },
      clientId: "mac-a",
      isAvailable: true,
      backgroundEnabled: true,
      isWatching: () => false,
      show: async (b) => {
        shown.push(b.id);
      },
      reportDeliveryFailed: async (entityId, deliveryId) => {
        reported.push([entityId, deliveryId]);
      },
    }),
  ).toBe("ignored-other-client");

  expect(
    await deliverNativeNotification({
      record,
      delivery: { id: "deliv-4", targetClientId: "mac-a" },
      clientId: "mac-a",
      isAvailable: true,
      backgroundEnabled: true,
      isWatching: () => true,
      show: async (b) => {
        shown.push(b.id);
      },
      reportDeliveryFailed: async (entityId, deliveryId) => {
        reported.push([entityId, deliveryId]);
      },
    }),
  ).toBe("suppressed-watching");

  expect(
    await deliverNativeNotification({
      record,
      delivery: { id: "deliv-5", targetClientId: "mac-a" },
      clientId: "mac-a",
      isAvailable: true,
      backgroundEnabled: true,
      isWatching: () => false,
      show: async (b) => {
        shown.push(b.id);
      },
      reportDeliveryFailed: async (entityId, deliveryId) => {
        reported.push([entityId, deliveryId]);
      },
    }),
  ).toBe("delivered");

  expect(shown).toEqual(["cairn:todo:todo-9"]);
  expect(reported).toEqual([]);
});
