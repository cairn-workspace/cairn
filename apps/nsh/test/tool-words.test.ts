import { expect, test } from "nsh/test";
import { TOOL_NAMES } from "../../../packages/shared/src/protocol/tool-names";
import { toolTitle } from "../src/lib/trace-text";
import { describeTool } from "../src/lib/work-trace";

test("no Cairn tool shows its internal name", () => {
  const bare = Object.values(TOOL_NAMES).filter((name) =>
    (["zh", "en"] as const).some((locale) => toolTitle(describeTool(name)[0], locale) === name),
  );
  expect(bare).toEqual([]);
});
