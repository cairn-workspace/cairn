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
  expect(styles.code).toEqual({ fontFamily: "monospace", fontSize: 13 });
  expect(styles.codeBlockCode).toEqual({ fontSize: 13, lineHeight: 20 });
  expect(styles.heading1).toEqual({ fontSize: 20, lineHeight: 26, letterSpacing: -0.4, marginTop: 22, marginBottom: 8 });
  expect(styles.heading2).toEqual({ fontSize: 17, lineHeight: 23, letterSpacing: -0.25, marginTop: 20, marginBottom: 6 });
  expect(styles.heading3).toEqual({ fontSize: 15, lineHeight: 22, letterSpacing: -0.1, marginTop: 18, marginBottom: 6 });
  expect(styles.heading4).toEqual({ fontSize: 15, lineHeight: 22, marginTop: 16, marginBottom: 4 });
  for (const key of ["heading1", "heading2", "heading3", "heading4"] as const) {
    const style = styles[key] as { marginTop: number; marginBottom: number };
    expect(style.marginTop > style.marginBottom).toBe(true);
  }
});
