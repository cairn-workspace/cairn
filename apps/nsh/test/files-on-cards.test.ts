import { expect, test } from "nsh/test";
import type { CairnMessage } from "../src/api/types";
import { filesShownOnCards } from "../src/lib/pending-question";

const file = (id: string): CairnMessage => ({ id: `worker-attach-${id}`, role: "assistant", content: `[${id}.html](attachment:team/${id}.html)`, createdAt: 1000 });
const shown = (id: string) => ({ attachmentId: id, key: `team/${id}.html`, label: `${id}.html`, ext: "html" });
const card = (status: string, files: string[], own: string[] = []): CairnMessage => ({
  id: `ask-${status}-${files.join("")}`,
  role: "assistant",
  createdAt: 2000,
  content: JSON.stringify({
    kind: "ask_user_question",
    requestId: `ask-${status}-${files.join("")}`,
    status,
    questions: [{ header: "Plan", question: "Which one?", options: [{ label: "A" }], attachments: own.map(shown) }],
    answers: status === "answered" ? [{ header: "Plan", choices: ["A"] }] : null,
    attachments: files.map(shown),
  }),
});

test("a file on a question is not shown a second time above it", () => {
  const ids = filesShownOnCards([file("plan"), file("own"), file("other"), card("pending", ["plan"], ["own"])]);
  expect([...ids].sort()).toEqual(["worker-attach-own", "worker-attach-plan"]);
  expect([...filesShownOnCards([file("plan"), card("answered", ["plan"])])]).toEqual(["worker-attach-plan"]);
});

test("a file stays where it is when its question was skipped or there is none", () => {
  expect(filesShownOnCards([file("plan"), card("cancelled", ["plan"])]).size).toBe(0);
  expect(filesShownOnCards([file("plan")]).size).toBe(0);
});
