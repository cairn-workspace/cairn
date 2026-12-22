import { expect, test } from "nsh/test";
import { phrase } from "../src/lib/phrase";

test("a Chinese name joins the sentence without a space, a Latin one keeps it", () => {
  expect(phrase`准备处理 ${"网店"}`).toBe("准备处理网店");
  expect(phrase`准备处理 ${"cairn"}`).toBe("准备处理 cairn");
  expect(phrase`换到 ${"客厅的 Mac"} 继续`).toBe("换到客厅的 Mac 继续");
  expect(phrase`换到 ${"Mac 工作站"} 继续`).toBe("换到 Mac 工作站继续");
  expect(phrase`移除 ${"网店 改版"}？`).toBe("移除网店 改版？");
  expect(phrase`没有名字`).toBe("没有名字");
});
