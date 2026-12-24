import { expect, test } from "nsh/test";
import { buildMcpDirectory, describeApp } from "../src/lib/mcp-directory";

test("the apps shown first describe themselves in Chinese", () => {
  const first = buildMcpDirectory([]).slice(0, 24);
  expect(first.filter((app) => !/[\u4e00-\u9fff]/.test(app.description)).map((app) => app.name)).toEqual([]);
});

test("other apps drop the name they start with", () => {
  expect(describeApp("ahrefs", "Ahrefs", "Ahrefs is an SEO and marketing platform")).toBe("SEO and marketing platform");
  expect(describeApp("klaviyo", "Klaviyo", "Klaviyo is a data-driven email platform")).toBe("Data-driven email platform");
  expect(describeApp("affinity", "Affinity", "Affinity helps investors close deals")).toBe("Affinity helps investors close deals");
  expect(describeApp("x", "X", "Is a thing")).toBe("Is a thing");
});
