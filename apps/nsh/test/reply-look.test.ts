import { expect, test } from "nsh/test";
import {
  buildReplyMarkdownStyles,
  REPLY_BLOCK_BORDER_WIDTH,
  REPLY_BLOCK_RADIUS,
} from "../src/ui/reply-markdown-styles";

test("reply markdown styles apply rounded 14 hairline frame and horizontal-only table lines", () => {
  const styles = buildReplyMarkdownStyles("#e2e2e1", {
    searchMatch: { backgroundColor: "#ffb34059" },
  });

  expect(REPLY_BLOCK_RADIUS).toBe(14);
  expect(REPLY_BLOCK_BORDER_WIDTH).toBe(0.5);
  expect(styles.codeBlock).toEqual({
    borderRadius: 14,
    borderWidth: 0.5,
    borderColor: "#e2e2e1",
  });
  expect(styles.alert).toEqual({
    borderRadius: 14,
    borderWidth: 0.5,
  });
  expect(styles.table).toEqual({
    borderRadius: 14,
    borderWidth: 0.5,
    borderColor: "#e2e2e1",
    overflow: "hidden",
  });
  expect(styles.tableGrid).toEqual({
    borderTopWidth: 0,
    borderLeftWidth: 0,
  });
  expect(styles.tableCell).toEqual({
    borderRightWidth: 0,
    borderBottomWidth: 0.5,
    borderColor: "#e2e2e1",
  });
  expect(styles.tableHeaderCell).toEqual({
    borderRightWidth: 0,
    fontWeight: "600",
  });
  expect(styles.searchMatch).toEqual({ backgroundColor: "#ffb34059" });
});
