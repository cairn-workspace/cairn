import { expect, test } from "nsh/test";
import { reorderDragOf, reorderIds } from "../src/ui/drag-reorder";

test("reorderIds moves items before or after the drop target without mutating input", () => {
  const input = ["a", "b", "c", "d"];
  expect(reorderIds(input, "d", "a", "before")).toEqual(["d", "a", "b", "c"]);
  expect(reorderIds(input, "a", "c", "after")).toEqual(["b", "c", "a", "d"]);
  expect(reorderIds(input, "b", "d", "before")).toEqual(["a", "c", "b", "d"]);
  expect(reorderIds(input, "b", "b", "before")).toEqual(["a", "b", "c", "d"]);
  expect(reorderIds(input, "missing", "a", "before")).toEqual(["a", "b", "c", "d"]);
  expect(input).toEqual(["a", "b", "c", "d"]);
});

test("reorderDragOf isolates drag payloads by group", () => {
  const payload = { kind: "reorder", group: "providers", id: "codex" };
  expect(reorderDragOf(payload, "providers")).toEqual(payload);
  expect(reorderDragOf(payload, "accounts")).toBeNull();
  expect(reorderDragOf({ kind: "other", group: "providers", id: "codex" }, "providers")).toBeNull();
});
