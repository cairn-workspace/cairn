import type { TextViewCodeAction, TextViewStyles } from "nsh/base";
import { t } from "../i18n";

export const REPLY_BLOCK_RADIUS = 14;
export const REPLY_BLOCK_BORDER_WIDTH = 0.5;

/** The letters of code in a sentence, selected or not: any difference moves the words after it. */
export const INLINE_CODE_TEXT = { fontFamily: "monospace", fontSize: 13 };

export const codeBlockActions = (): TextViewCodeAction[] => [{ id: "copy", label: t("convParts.copy") }];

export function buildReplyMarkdownStyles(borderColor: string, extra?: TextViewStyles): TextViewStyles {
  return {
    heading: {
      fontWeight: "600",
    },
    heading1: {
      fontSize: 20,
      lineHeight: 26,
      letterSpacing: -0.4,
      marginTop: 22,
      marginBottom: 8,
    },
    heading2: {
      fontSize: 17,
      lineHeight: 23,
      letterSpacing: -0.25,
      marginTop: 20,
      marginBottom: 6,
    },
    heading3: {
      fontSize: 15,
      lineHeight: 22,
      letterSpacing: -0.1,
      marginTop: 18,
      marginBottom: 6,
    },
    heading4: {
      fontSize: 15,
      lineHeight: 22,
      marginTop: 16,
      marginBottom: 4,
    },
    code: INLINE_CODE_TEXT,
    codeBlockCode: {
      fontSize: 13,
      lineHeight: 20,
    },
    codeBlockHeader: {
      top: 12,
      right: 12,
    },
    codeBlock: {
      borderRadius: REPLY_BLOCK_RADIUS,
      borderWidth: REPLY_BLOCK_BORDER_WIDTH,
      borderColor,
    },
    alert: {
      borderRadius: REPLY_BLOCK_RADIUS,
      borderWidth: REPLY_BLOCK_BORDER_WIDTH,
    },
    table: {
      borderRadius: REPLY_BLOCK_RADIUS,
      borderWidth: REPLY_BLOCK_BORDER_WIDTH,
      borderColor,
      overflow: "hidden",
    },
    tableGrid: {
      borderTopWidth: 0,
      borderLeftWidth: 0,
    },
    tableHead: {
      borderBottomWidth: 1,
      borderColor,
    },
    tableRow: {
      borderBottomWidth: REPLY_BLOCK_BORDER_WIDTH,
      borderColor,
    },
    tableCell: {
      borderRightWidth: 0,
      borderBottomWidth: REPLY_BLOCK_BORDER_WIDTH,
      borderColor,
    },
    tableHeaderCell: {
      borderRightWidth: 0,
      fontWeight: "600",
    },
    details: {
      borderRadius: REPLY_BLOCK_RADIUS,
      borderWidth: REPLY_BLOCK_BORDER_WIDTH,
      borderColor,
      padding: 12,
    },
    summary: {
      fontWeight: "600",
    },
    summaryMarker: {
      opacity: 0.65,
    },
    ...extra,
  };
}
