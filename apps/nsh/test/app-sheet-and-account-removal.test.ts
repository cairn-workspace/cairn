import { expect, test } from "nsh/test";
import { removeAccountDescriptionKey } from "../src/lib/accounts";

test("removeAccountDescriptionKey suppresses host-signout warning for directory-isolated vendors", () => {
  expect(removeAccountDescriptionKey("antigravity", { hostLogin: true })).toBe("accountParts.removeDescriptionLocal");
  expect(removeAccountDescriptionKey("claude", { hostLogin: true })).toBe("accountParts.removeDescriptionLocal");
  expect(removeAccountDescriptionKey("codex", { hostLogin: true })).toBe("accountParts.removeDescriptionLocal");
  expect(removeAccountDescriptionKey("claude-code", { hostLogin: true })).toBe("accountParts.removeDescriptionLocal");
  expect(removeAccountDescriptionKey("openai-codex", { hostLogin: true })).toBe("accountParts.removeDescriptionLocal");
  expect(removeAccountDescriptionKey("cursor", { hostLogin: true })).toBe("accountParts.removeDescriptionHostLogin");
  expect(removeAccountDescriptionKey("doubao", { hostLogin: true })).toBe("accountParts.removeDescriptionHostLogin");
  expect(removeAccountDescriptionKey("cursor", { hostLogin: false })).toBe("accountParts.removeDescriptionLocal");
});
