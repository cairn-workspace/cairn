import { expect, test } from "nsh/test";
import { isConflict, isLoginExpired, requestError, unreachableError } from "../src/lib/request-error";

test("a failed request reads as one plain sentence", () => {
  expect(requestError(409, '{"error":"分支已存在"}').message).toBe("分支已存在");
  expect(requestError(400, '{"message":"bad"}').message).toBe("bad");
  expect(requestError(502, "<html>Bad Gateway</html>").message).toBe("服务器暂时出错（502），请稍后再试");
  expect(requestError(404, "").message).toBe("服务器上找不到它，可能已被删除");
  expect(requestError(418, "{}").message).toBe("请求没有成功（418）");
  expect(unreachableError("https://cairn.test/api/bootstrap").message).toBe("连不上 cairn.test，请检查网络");
});

test("only a refused login counts as an expired one", () => {
  expect(isLoginExpired(requestError(401, '{"error":"Unauthorized"}'))).toBe(true);
  expect(isLoginExpired(requestError(403, ""))).toBe(false);
  expect(isLoginExpired(new Error("HTTP 401"))).toBe(false);
  expect(isConflict(requestError(409, "{}"))).toBe(true);
});
