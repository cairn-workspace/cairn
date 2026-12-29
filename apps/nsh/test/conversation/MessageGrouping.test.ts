import { expect, test } from "nsh/test";
import { setLocale } from "../../src/i18n";
import {
  formatTimeDivider,
  isGroupedUserPair,
  shouldShowTimeDivider,
  TIME_DIVIDER_GAP_MS,
} from "../../src/lib/message-grouping";

const atLocal = (year: number, month: number, day: number, hour: number, minute: number) =>
  new Date(year, month - 1, day, hour, minute, 0, 0).getTime();

test("shouldShowTimeDivider triggers on 5-minute gap or local day boundary", () => {
  const base = atLocal(2026, 12, 26, 14, 6);
  expect(TIME_DIVIDER_GAP_MS).toBe(5 * 60 * 1000);
  expect(shouldShowTimeDivider(null, base)).toBe(false);
  expect(shouldShowTimeDivider(base, null)).toBe(false);
  expect(shouldShowTimeDivider(base, base + TIME_DIVIDER_GAP_MS - 1)).toBe(false);
  expect(shouldShowTimeDivider(base, base + TIME_DIVIDER_GAP_MS)).toBe(true);
  expect(shouldShowTimeDivider(atLocal(2026, 12, 25, 23, 59), atLocal(2026, 12, 26, 0, 1))).toBe(true);
});

test("isGroupedUserPair groups only consecutive unblocked same-day user messages under gap", () => {
  const base = atLocal(2026, 12, 26, 14, 6);
  const u1 = { role: "user", at: base };
  const u2 = { role: "user", at: base + 60_000 };
  const uLater = { role: "user", at: base + TIME_DIVIDER_GAP_MS };
  const a1 = { role: "assistant", at: base + 30_000 };

  expect(isGroupedUserPair(u1, u2)).toBe(true);
  expect(isGroupedUserPair(u1, uLater)).toBe(false);
  expect(isGroupedUserPair(u1, a1)).toBe(false);
  expect(isGroupedUserPair(a1, u2)).toBe(false);
  expect(isGroupedUserPair(u1, u2, { prevBlocked: true })).toBe(false);
  expect(isGroupedUserPair(u1, u2, { currBlocked: true })).toBe(false);
  expect(isGroupedUserPair(u1, u2, { hasIntervening: true })).toBe(false);
  expect(isGroupedUserPair({ role: "user", at: null }, u2)).toBe(false);
  expect(isGroupedUserPair(null, u2)).toBe(false);
});

test("formatTimeDivider formats today, yesterday, date, and yearDate in zh-CN and en-US", () => {
  const now = atLocal(2026, 12, 26, 15, 0);
  const today = atLocal(2026, 12, 26, 14, 6);
  const yesterday = atLocal(2026, 12, 25, 14, 6);
  const earlier = atLocal(2026, 12, 20, 9, 5);
  const lastYear = atLocal(2025, 12, 25, 14, 6);

  setLocale("zh-CN");
  expect(formatTimeDivider(today, now)).toBe("14:06");
  expect(formatTimeDivider(yesterday, now)).toBe("昨天 14:06");
  expect(formatTimeDivider(earlier, now)).toBe("12月20日 09:05");
  expect(formatTimeDivider(lastYear, now)).toBe("2025年12月25日 14:06");

  setLocale("en-US");
  expect(formatTimeDivider(today, now)).toBe("14:06");
  expect(formatTimeDivider(yesterday, now)).toBe("Yesterday 14:06");
  expect(formatTimeDivider(earlier, now)).toBe("Dec 20 09:05");
  expect(formatTimeDivider(lastYear, now)).toBe("Dec 25, 2025 14:06");
});
