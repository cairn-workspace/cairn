import { expect, test } from "nsh/test";
import type { CairnMessage } from "../../src/api/types";
import { taskMessageItems } from "../../src/lib/task-message-items";
import { richTimelineFixture } from "./rich-timeline-fixture";

const at = 1_770_000_000_000;
const user = (id: string, content: unknown, extra: Partial<CairnMessage> = {}) =>
  ({ id, role: "user", content, createdAt: at, ...extra }) as CairnMessage;

test("the messages of a task without a session are read as the items of a worker", () => {
  const items = taskMessageItems([
    user("a", "from the Coordinator", { origin: "synthetic" }),
    user("b", "from the owner", { origin: "user" }),
    user("c", "Scheduled follow-up you set earlier: look again", { origin: "automation" }),
    user("d", "a build finished", { origin: "notification" }),
    user("e", { type: "automation_trigger", scheduleId: "s1", name: "Nightly", rule: "0 4 * * *" }),
    user("f", "first words of an old task"),
  ]);
  expect(items.map((item) => [item.key, item.sender, item.systemKind, item.title])).toEqual([
    ["a", "coordinator", undefined, undefined],
    ["b", "owner", undefined, undefined],
    ["c", "system", "schedule", undefined],
    ["d", "system", "notification", undefined],
    ["e", "system", "schedule", "Nightly"],
    ["f", undefined, undefined, undefined],
  ]);
});

test("a tool call becomes work, and the words of a reply stay a reply", () => {
  const items = taskMessageItems(richTimelineFixture.coordinatorMessages as CairnMessage[]);
  const tool = items.find((item) => item.key === "m-rich-3:work");
  expect(tool?.kind).toBe("work");
  expect(tool?.steps).toHaveLength(1);
  expect(items.find((item) => item.key === "m-rich-2")).toMatchObject({ kind: "assistant" });
  expect(items.every((item) => typeof item.at === "number")).toBe(true);
});
