import { expect, test } from "nsh/test";
import { appCacheFolder, isDevApp } from "./src/lib/app-identity";

test("without an app around it the client keeps to the released app's folder and never says it is the dev app", () => {
  expect(isDevApp()).toBe(false);
  expect(appCacheFolder().endsWith("/Library/Caches/dev.cairn.nsh")).toBe(true);
});
