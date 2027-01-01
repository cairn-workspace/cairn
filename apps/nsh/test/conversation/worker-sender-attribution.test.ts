import { expect, test } from "nsh/test";
import type { OarStreamRecord } from "../../src/api/types";
import { lastSentOarText } from "../../src/lib/composer-recall";
import { oarEntryGroupState, type OarGroupableEntry } from "../../src/lib/message-grouping";
import { groupOarRecords } from "../../src/lib/work-trace";

function userRec(seq: number, payload: Record<string, unknown>): OarStreamRecord {
  return {
    sessionId: "sess_1",
    runEpoch: 1,
    globalSeq: seq,
    oarSeq: seq,
    kind: "user",
    payload,
    at: 1_700_000_000_000 + seq * 1_000,
  };
}

test("oarEntryGroupState does not mislabel truncated tail-window or explicit owner/system messages as coordinator", () => {
  const tailEntries: OarGroupableEntry[] = [
    { kind: "user", at: 1000 },
    { kind: "assistant", at: 2000 },
  ];
  expect(oarEntryGroupState(tailEntries, 0, true, 0, true).isCoordinator).toBe(false);
  expect(oarEntryGroupState(tailEntries, 0, true, 0, true).isFirstUser).toBe(false);
  expect(oarEntryGroupState(tailEntries, 0, true, 0, false).isCoordinator).toBe(true);
  expect(oarEntryGroupState(tailEntries, 0, true, 0, false).isFirstUser).toBe(true);

  const explicitOwner: OarGroupableEntry[] = [{ kind: "user", sender: "owner", at: 1000 }];
  expect(oarEntryGroupState(explicitOwner, 0, true, 0, false).isCoordinator).toBe(false);

  const explicitSystem: OarGroupableEntry[] = [{ kind: "user", sender: "system", at: 1000 }];
  expect(oarEntryGroupState(explicitSystem, 0, true, 0, false).isCoordinator).toBe(false);
});

test("groupOarRecords classifies string origins, structured InputOrigin objects, and legacy clientMessageId prefixes", () => {
  const items = groupOarRecords([
    userRec(1, { text: "owner string", origin: "user" }),
    userRec(2, { text: "owner obj", origin: { kind: "user", source: "owner" } }),
    userRec(3, { text: "owner bare obj", origin: { kind: "user" } }),
    userRec(4, { text: "coord obj", origin: { kind: "user", source: "coordinator" } }),
    userRec(5, { text: "steer obj", origin: { kind: "user", source: "steer_task" } }),
    userRec(6, { text: "msg obj", origin: { kind: "user", source: "message_task" } }),
    userRec(7, { text: "ship legacy", clientMessageId: "ship-abc" }),
    userRec(8, { text: "catchup legacy", clientMessageId: "main-catch-up-sha-1" }),
    userRec(9, { text: "sched obj", origin: { kind: "automation", source: "schedule" } }),
    userRec(10, { text: "notif obj", origin: { kind: "notification", source: "ci" } }),
    userRec(11, { text: "sched legacy", clientMessageId: "schedule-row-1" }),
  ]);

  expect(items.map((item) => item.sender)).toEqual([
    "owner",
    "owner",
    "owner",
    "coordinator",
    "coordinator",
    "coordinator",
    "coordinator",
    "system",
    "system",
    "system",
    "system",
  ]);
});

test("groupOarRecords forces main-catch-up records with legacy origin=coordinator to system/main-catch-up", () => {
  const items = groupOarRecords([
    userRec(1, {
      text: "The owner asked to merge this task, but main moved after you finished.",
      clientMessageId: "main-catch-up-sha-old",
      origin: "coordinator",
    }),
  ]);
  expect(items[0]?.sender).toBe("system");
  expect(items[0]?.systemKind).toBe("main-catch-up");
});

test("every kind of system input has its kind, whatever origin it was stored with", () => {
  const items = groupOarRecords([
    userRec(1, { text: "a", clientMessageId: "schedule-w1-1", origin: "system" }),
    userRec(2, { text: "b", clientMessageId: "schedule-w1-2", origin: "synthetic" }),
    userRec(3, { text: "c", origin: { kind: "automation", source: "schedule" } }),
    userRec(4, { text: "d", clientMessageId: "pr-autofix-7-abc-def", origin: "synthetic" }),
    userRec(5, { text: "e", origin: "system" }),
    userRec(6, { text: "f", origin: "user" }),
  ]);
  expect(items.map((item) => [item.sender, item.systemKind])).toEqual([
    ["system", "schedule"],
    ["system", "schedule"],
    ["system", "schedule"],
    ["system", "checks"],
    ["system", "other"],
    ["owner", undefined],
  ]);
});

test("groupOarRecords does not misclassify an owner message that quotes main-catch-up wording without protocol fields", () => {
  const items = groupOarRecords([
    userRec(1, {
      text: "The owner asked to merge this task, but let's inspect why that message showed up.",
      origin: { kind: "user", source: "owner" },
    }),
  ]);
  expect(items[0]?.sender).toBe("owner");
  expect(items[0]?.systemKind).toBeUndefined();
});

test("lastSentOarText skips both coordinator and system prompts", () => {
  const items = groupOarRecords([
    userRec(1, { text: "owner first", origin: { kind: "user", source: "owner" } }),
    userRec(2, { text: "coord steer", origin: { kind: "user", source: "coordinator" } }),
    userRec(3, { text: "scheduled wake", origin: { kind: "automation", source: "schedule" } }),
  ]);
  expect(lastSentOarText(items)).toBe("owner first");
});
