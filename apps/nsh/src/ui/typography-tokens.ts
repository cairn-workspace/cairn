import type { TextStyle } from "nsh";

export const TYPE = {
  heroWelcome: "text-[42px] font-medium leading-[48px] tracking-[-0.03em]",
  heroDisplay: "text-[38px] font-semibold leading-[44px] tracking-[-0.03em]",
  heroCompact: "text-[32px] font-semibold leading-[38px] tracking-[-0.025em]",
  metricLarge: "text-[34px] font-semibold leading-[38px] tracking-[-0.03em]",
  pageTitle: "text-[28px] font-medium leading-[34px] tracking-[-0.025em]",
  metricPage: "text-[28px] font-semibold leading-[32px] tracking-[-0.025em]",
  headingLarge: "text-[22px] font-semibold leading-[28px] tracking-[-0.02em]",
  metricMedium: "text-[20px] font-semibold leading-[26px] tracking-[-0.02em]",
  noticeTitle: "text-[18px] font-semibold leading-[24px] tracking-[-0.015em]",
  heading: "text-[17px] font-semibold leading-[23px] tracking-[-0.01em]",
  sheetTitle: "text-[16px] leading-[22px] tracking-[-0.01em]",
  reading: "text-[15px] leading-[24px]",
  trace: "text-[13px] leading-[18px]",
} as const;

export const TABULAR_STYLE: TextStyle = { fontVariant: ["tabular-nums"] };

export const MEASURE = {
  conversation: "max-w-[760px]",
  composer: "max-w-[760px]",
  startComposer: "max-w-[608px]",
  workTrace: "max-w-[680px]",
} as const;

const CJK_END_PUNCTUATION = /[\u3002\uff1f\uff01\uff0c\u3001\uff1b\uff1a]$/;

export function opticalCenterPadding(
  text: string,
  fontSizePx: number,
  baseHorizontalPx: number,
): { paddingLeft: number; paddingRight: number } {
  const offset = CJK_END_PUNCTUATION.test(text.trim()) ? Math.round(fontSizePx * 0.5) : 0;
  return {
    paddingLeft: baseHorizontalPx + offset,
    paddingRight: baseHorizontalPx,
  };
}
