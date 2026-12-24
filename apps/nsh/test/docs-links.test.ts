import { expect, test } from "nsh/test";
import { CAIRN_DOCS_ORIGIN, cairnDocsUrl } from "../src/lib/docs-links";
import { buildSearchItems } from "../src/lib/search-items";

test("cairnDocsUrl defaults to Chinese docs when locale is missing or zh", () => {
  expect(cairnDocsUrl(undefined)).toBe(`${CAIRN_DOCS_ORIGIN}/zh-cn/docs/intro/`);
  expect(cairnDocsUrl(null)).toBe(`${CAIRN_DOCS_ORIGIN}/zh-cn/docs/intro/`);
  expect(cairnDocsUrl("zh")).toBe(`${CAIRN_DOCS_ORIGIN}/zh-cn/docs/intro/`);
  expect(cairnDocsUrl("zh-CN")).toBe(`${CAIRN_DOCS_ORIGIN}/zh-cn/docs/intro/`);
});

test("cairnDocsUrl maps English locales to root English docs", () => {
  expect(cairnDocsUrl("en")).toBe(`${CAIRN_DOCS_ORIGIN}/docs/intro/`);
  expect(cairnDocsUrl("en-US")).toBe(`${CAIRN_DOCS_ORIGIN}/docs/intro/`);
  expect(cairnDocsUrl("EN-gb")).toBe(`${CAIRN_DOCS_ORIGIN}/docs/intro/`);
});

test("cairnDocsUrl supports specific doc pages in both languages", () => {
  expect(cairnDocsUrl("zh", "install")).toBe(`${CAIRN_DOCS_ORIGIN}/zh-cn/docs/install/`);
  expect(cairnDocsUrl("en", "install")).toBe(`${CAIRN_DOCS_ORIGIN}/docs/install/`);
  expect(cairnDocsUrl("zh", "first-task")).toBe(`${CAIRN_DOCS_ORIGIN}/zh-cn/docs/first-task/`);
  expect(cairnDocsUrl("en", "shortcuts")).toBe(`${CAIRN_DOCS_ORIGIN}/docs/shortcuts/`);
});

test("search palette includes docs action alongside shortcuts", () => {
  const items = buildSearchItems({ todos: [], projects: [], scope: "all", searching: true, inTask: false });
  const ids = items.flatMap((item) => (item.target.kind === "action" ? [item.target.actionId] : []));
  expect(ids).toContain("docs");
  expect(ids).toContain("shortcuts");
});
