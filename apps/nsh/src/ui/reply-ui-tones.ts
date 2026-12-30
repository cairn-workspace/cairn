export const REPLY_UI_TONES: Record<string, string> = {
  good: "text-status-running",
  warning: "text-status-waiting",
  bad: "text-status-error",
};

export const REPLY_UI_TONE_FILLS: Record<string, string> = {
  good: "bg-status-running-soft",
  warning: "bg-status-waiting-soft",
  bad: "bg-status-error-soft",
};

export const replyUiToneOf = (tone: string) =>
  ({ green: "good", success: "good", yellow: "warning", red: "bad", error: "bad" })[tone] ?? tone;
