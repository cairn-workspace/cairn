import { expect, test } from "nsh/test";
import type { CairnMessage } from "../src/api/types";
import { placeMessage } from "../src/lib/message-order";

const said = (id: string, createdAt: number, role: "user" | "assistant" = "user"): CairnMessage => ({ id, role, content: id, createdAt });
const ids = (messages: readonly CairnMessage[]) => messages.map((m) => m.id);

test("the answer that was cut stays above the message that cut it", () => {
  const shown = [said("question", 10), said("queued", 20), said("cuts in", 40)];
  expect(ids(placeMessage(shown, said("cut answer", 39, "assistant")))).toEqual(["question", "queued", "cut answer", "cuts in"]);
});

test("the answer that was cut stays above a message the server has not echoed yet", () => {
  const shown = [said("question", 10), { ...said("local-1", 5), content: "cuts in" }];
  expect(ids(placeMessage(shown, said("cut answer", 39, "assistant")))).toEqual(["question", "cut answer", "local-1"]);
});

test("the server's copy takes the place of the one just typed, and a second copy adds nothing", () => {
  const typed = [said("question", 10), { ...said("local-1", 5), content: "cuts in" }];
  const echo = { ...said("m2", 40), content: "cuts in" };
  const once = placeMessage(typed, echo);
  expect(ids(once)).toEqual(["question", "m2"]);
  expect(ids(placeMessage(once, echo))).toEqual(["question", "m2"]);
});

test("a message without a time goes last", () => {
  expect(ids(placeMessage([said("question", 10)], { id: "note", role: "assistant", content: "note" }))).toEqual(["question", "note"]);
});
