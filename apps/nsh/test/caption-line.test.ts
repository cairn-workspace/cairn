import { expect, test } from "nsh/test";
import { captionLine } from "../src/lib/caption-line";

const LONG = "周五之前能好，我先改付款页，再把登录页的错误提示一起换掉，测试今天晚上跑完。";
const whole = (line: ReturnType<typeof captionLine>) => line.gone + line.going + line.now;

test("the caption follows the voice, so the end of a long sentence is seen too", () => {
  expect(whole(captionLine(LONG, 0))).toBe("周五");
  expect(captionLine(LONG, 0.3).gone).toBe("");
  const end = captionLine(LONG, 1);
  expect(whole(end).endsWith("测试今天晚上跑完。")).toBe(true);
  expect(whole(end).startsWith("周五")).toBe(false);
  expect(end.gone.length).toBe(3);
});

test("a short sentence shows at once until the player says where it is", () => {
  expect(captionLine("好的。", null)).toEqual({ gone: "", going: "", now: "好的。" });
});
