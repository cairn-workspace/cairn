import { expect, test } from "nsh/test";
import { isCardMessage, projectCreateCardOf } from "../src/lib/code-card";

test("projectCreateCardOf parses waiting, created, and declined cards and marks them as card messages", () => {
  const waiting = {
    kind: "create_project",
    requestId: "projreq-1",
    status: "waiting",
    proposedName: "Notes",
    description: "Collect meeting notes",
    askedFor: ["msg-1"],
  };
  expect(projectCreateCardOf(waiting)?.proposedName).toBe("Notes");
  expect(projectCreateCardOf(JSON.stringify(waiting))?.status).toBe("waiting");
  expect(isCardMessage(waiting)).toBe(true);

  const created = {
    ...waiting,
    status: "created",
    created: {
      projectId: "proj-1",
      projectName: "Team Notes",
      linked: { repoKind: "github", label: "org/notes" },
    },
    settledAt: 1700000000000,
  };
  expect(projectCreateCardOf(created)?.created?.projectName).toBe("Team Notes");
  expect(isCardMessage(created)).toBe(true);

  const declined = { ...waiting, status: "declined", settledAt: 1700000000001 };
  expect(projectCreateCardOf(declined)?.status).toBe("declined");

  expect(projectCreateCardOf("plain assistant text")).toBeNull();
  expect(isCardMessage("plain assistant text")).toBe(false);
});
