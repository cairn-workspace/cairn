import type { TextStyle } from "nsh";
import type { TextViewStyles } from "nsh/base";

export const NBSP = "\u00a0";

export const TABULAR_NUMS_STYLE: TextStyle = {
  fontVariant: ["tabular-nums"],
};

export const DISPLAY_HEADING = {
  welcome: "text-[42px] font-medium tracking-[-0.025em] leading-[48px]",
  hero: "text-[38px] font-semibold tracking-[-0.025em] leading-[44px]",
  heroCompact: "text-[32px] font-semibold tracking-[-0.022em] leading-[38px]",
  greeting: "text-[28px] font-medium tracking-[-0.02em] leading-[34px]",
  section: "text-[22px] font-semibold tracking-[-0.015em] leading-[28px]",
  kpiLarge: "text-[34px] font-semibold tracking-[-0.022em] leading-[40px]",
  kpi: "text-[28px] font-semibold tracking-[-0.02em] leading-[34px]",
} as const;

export const CONVERSATION_MEASURE = {
  containerPx: 760,
  prosePx: 680,
  containerClass: "w-full max-w-[760px] self-center px-10 pb-5 gap-7",
  composerClass: "max-w-[760px]",
  proseClass: "w-full max-w-[680px]",
} as const;

export const PROSE_TYPOGRAPHY = {
  reading: "text-[15px] leading-[24px]",
  trace: "text-[13px] leading-[18px]",
  traceMono: "text-[13px] font-mono leading-[18px]",
  inlineCodePx: 13,
} as const;

export const MARKDOWN_TYPOGRAPHY_STYLES: TextViewStyles = {
  heading1: {
    fontSize: 20,
    lineHeight: 28,
    letterSpacing: -0.3,
    fontWeight: "600",
    marginTop: 18,
    marginBottom: 8,
  },
  heading2: {
    fontSize: 17,
    lineHeight: 24,
    letterSpacing: -0.2,
    fontWeight: "600",
    marginTop: 16,
    marginBottom: 6,
  },
  heading3: {
    fontSize: 15,
    lineHeight: 22,
    letterSpacing: -0.1,
    fontWeight: "600",
    marginTop: 14,
    marginBottom: 4,
  },
  heading4: {
    fontSize: 15,
    lineHeight: 22,
    fontWeight: "600",
    marginTop: 12,
    marginBottom: 4,
  },
  paragraph: {
    marginBottom: 10,
  },
  code: {
    fontSize: PROSE_TYPOGRAPHY.inlineCodePx,
  },
  codeBlockCode: {
    fontSize: PROSE_TYPOGRAPHY.inlineCodePx,
    lineHeight: 19,
  },
};

const TRAILING_CJK_FULLWIDTH_PUNCT = /[。？！，、：；）》」』】]$/;

export function opticalCenterStyle(text: string, fontSizePx: number): TextStyle | undefined {
  if (!TRAILING_CJK_FULLWIDTH_PUNCT.test(text.trimEnd())) return undefined;
  return { paddingLeft: Math.round(fontSizePx * 0.5) };
}
