import { expect, test } from "nsh/test";
import { composerDocText, composerTextDoc } from "../src/lib/composer-doc";
import { matchSuggestions, mentionFromAttrs, mentionPieces, mentionsAsText, mentionToken, startsMention, stepSuggestion } from "../src/lib/mentions";

test("a mention is written as the token the web app sends, and read back", () => {
  const mention = { kind: "skill" as const, id: "s1", label: "a]b\\c" };
  expect(mentionToken(mention)).toBe("[a\\]b\\\\c](skill:s1)");
  expect(mentionPieces(`用 ${mentionToken(mention)} 看`)).toEqual([{ text: "用 " }, { mention }, { text: " 看" }]);
  expect(mentionsAsText("看 [cairn](project:p1) 和 [文档](https://example.com)")).toBe("看 @cairn 和 [文档](https://example.com)");
});

test("a draft with mentions survives the trip through the editor's document", () => {
  const text = "先看 [cairn](project:p1) \n再用 [diagnosing-bugs](skill:s1)";
  expect(composerDocText(composerTextDoc(text))).toBe(text);
});

test("matches start with the best name inside each group and groups keep their order", () => {
  const rows = [
    { id: "1", group: "a", label: "deep-review" },
    { id: "2", group: "a", label: "review" },
    { id: "3", group: "b", label: "用量", keywords: ["usage"] },
    { id: "4", group: "b", label: "preview" },
  ];
  expect(matchSuggestions(rows, "re").map((r) => r.id)).toEqual(["2", "1", "4"]);
  expect(matchSuggestions(rows, "us").map((r) => r.id)).toEqual(["3"]);
  expect(matchSuggestions(rows, "zzz")).toEqual([]);
});

test("the arrows skip rows that cannot be chosen and wrap around", () => {
  const rows = [{ id: "1", group: "a", label: "1", blocked: "停用" }, { id: "2", group: "a", label: "2" }, { id: "3", group: "a", label: "3" }];
  expect(stepSuggestion(rows, -1, 1)).toBe(1);
  expect(stepSuggestion(rows, 2, 1)).toBe(1);
  expect(stepSuggestion(rows, 1, -1)).toBe(2);
  expect(stepSuggestion([rows[0]!], 0, 1)).toBe(-1);
});

test("an @ inside an address is text, one after Chinese or a space is a mention", () => {
  expect(startsMention("alex")).toBe(false);
  expect(startsMention("看看")).toBe(true);
  expect(startsMention(" ")).toBe(true);
  expect(startsMention("")).toBe(true);
});

test("mentionFromAttrs validates node attributes and falls back safely on invalid values", () => {
  expect(mentionFromAttrs({ kind: "project", id: "p1", label: "cairn" })).toEqual({
    kind: "project",
    id: "p1",
    label: "cairn",
  });
  expect(mentionFromAttrs({ kind: "unknown-kind", id: 123, label: null })).toEqual({
    kind: "skill",
    id: "",
    label: "",
  });
  expect(mentionFromAttrs({})).toEqual({
    kind: "skill",
    id: "",
    label: "",
  });
});
