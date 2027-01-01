import {
  CLOCK_MERIDIEM_AFTERNOON,
  CLOCK_MERIDIEM_EARLY,
  CLOCK_MERIDIEM_EVENING,
  LOCAL_DATE_AND_CLOCK_RE,
  MONTHLY_QUOTA_EXHAUSTED_ZH_RE,
} from '../tools/chinese-detection-patterns.js';

const FAILURE_TEXT_SCAN_LIMIT = 8_192;

export function scanFailureText(text: string): string {
  return text.length > FAILURE_TEXT_SCAN_LIMIT ? text.slice(0, FAILURE_TEXT_SCAN_LIMIT) : text;
}

export const RETRY_AFTER_MIN_MS = 5_000;
export const RETRY_AFTER_MAX_MS = 24 * 60 * 60 * 1000;

export const QUOTA_RESUME_MAX_MS = 31 * 24 * 60 * 60 * 1000;

export function parseRetryAfterMs(rawText: string): number | null {
  const text = scanFailureText(rawText);
  const match =
    /retry[ _-]?after[ \t:=]+(\d+)(?:[ \t]*(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b)?/i.exec(
      text,
    );
  if (match === null) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = match[2]?.toLowerCase() ?? 's';
  const multiplier =
    unit === 'ms' || unit.startsWith('milli') || unit.startsWith('msec')
      ? 1
      : unit.startsWith('m')
        ? 60_000
        : unit.startsWith('h')
          ? 3_600_000
          : 1_000;
  const ms = value * multiplier;
  return ms <= RETRY_AFTER_MAX_MS ? ms : null;
}

const zoneFormats = new Map<string, Intl.DateTimeFormat>();

function zonedParts(ts: number, timeZone: string): Record<string, string> {
  let format = zoneFormats.get(timeZone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    zoneFormats.set(timeZone, format);
  }
  const parts: Record<string, string> = {};
  for (const part of format.formatToParts(new Date(ts))) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  return parts;
}

function zonedTimeMs(
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hours: number,
  minutes: number,
): number {
  const wallClock = Date.UTC(year, month - 1, day, hours, minutes);
  let ts = wallClock;
  for (let pass = 0; pass < 2; pass += 1) {
    const parts = zonedParts(ts, timeZone);
    const seen = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour) % 24,
      Number(parts.minute),
    );
    ts = wallClock - (seen - ts);
  }
  return ts;
}

function wallClockMs(
  timeZone: string | undefined,
  year: number,
  month: number,
  day: number,
  hours: number,
  minutes: number,
  now: number,
): number {
  if (timeZone !== undefined) return zonedTimeMs(timeZone, year, month, day, hours, minutes);
  const base = new Date(now);
  base.setFullYear(year, month - 1, day);
  base.setHours(hours, minutes, 0, 0);
  return base.getTime();
}

function localDateAndClock(text: string, now: number, timeZone?: string): number | null {
  const match = LOCAL_DATE_AND_CLOCK_RE.exec(text);
  if (match === null) return null;
  const month = Number(match[2]);
  const day = Number(match[3]);
  let hours = Number(match[5]);
  const minutes = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (minutes > 59) return null;
  const meridiem = match[4];
  if (
    (meridiem === CLOCK_MERIDIEM_AFTERNOON || meridiem === CLOCK_MERIDIEM_EVENING) &&
    hours >= 1 &&
    hours <= 11
  ) {
    hours += 12;
  }
  if (meridiem === CLOCK_MERIDIEM_EARLY && hours === 12) hours = 0;
  if (hours > 23) return null;
  if (match[1] !== undefined) {
    const year = Number(match[1]);
    const candidate = wallClockMs(timeZone, year, month, day, hours, minutes, now);
    return Number.isFinite(candidate) ? candidate : null;
  }
  const year =
    timeZone !== undefined ? Number(zonedParts(now, timeZone).year) : new Date(now).getFullYear();
  const candidate = wallClockMs(timeZone, year, month, day, hours, minutes, now);
  if (!Number.isFinite(candidate)) return null;
  if (candidate > now) return candidate;
  const rolled = wallClockMs(timeZone, year + 1, month, day, hours, minutes, now);
  return Number.isFinite(rolled) && rolled > now ? rolled : null;
}

const UTC_OFFSET_DATE_TIME_RE =
  /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?[ \t]*(?:UTC|GMT|Z)(?:([+-])(\d{1,2})(?::?(\d{2}))?)?(?![A-Za-z])/i;

export function parseQuotaResetAt(
  rawText: string,
  now = Date.now(),
  horizonMs = RETRY_AFTER_MAX_MS,
  timeZone?: string,
): number | null {
  const text = scanFailureText(rawText);
  const local = localDateAndClock(text, now, timeZone);
  if (local !== null && local > now && local - now <= horizonMs) return local;

  const offsetMatch = UTC_OFFSET_DATE_TIME_RE.exec(text);
  if (offsetMatch !== null) {
    const [, year, month, day, hour, minute, second, sign, offsetHours, offsetMinutes] =
      offsetMatch;
    const offsetMs =
      sign === undefined
        ? 0
        : (sign === '-' ? -1 : 1) *
          (Number(offsetHours) * 60 + Number(offsetMinutes ?? 0)) *
          60_000;
    const parsed =
      Date.UTC(
        Number(year),
        Number(month) - 1,
        Number(day),
        Number(hour),
        Number(minute),
        Number(second ?? 0),
      ) - offsetMs;
    if (Number.isFinite(parsed) && parsed > now && parsed - now <= horizonMs) return parsed;
  }

  const isoMatch =
    /(?:resets?(?:\s+at)?|retry[ _-]?at|available\s+at|until)[\s:=]+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/i.exec(
      text,
    );
  if (isoMatch?.[1] !== undefined) {
    const parsed = Date.parse(isoMatch[1]);
    if (Number.isFinite(parsed) && parsed > now && parsed - now <= horizonMs) {
      return parsed;
    }
  }

  const epochMatch = /resets?_?at["'\s:=]+(\d{10,13})\b/i.exec(text);
  if (epochMatch?.[1] !== undefined) {
    const raw = Number(epochMatch[1]);
    const parsed = epochMatch[1].length <= 10 ? raw * 1_000 : raw;
    if (Number.isFinite(parsed) && parsed > now && parsed - now <= horizonMs) {
      return parsed;
    }
  }

  const httpDateMatch =
    /retry[ _-]?after[ \t:=]+([A-Za-z]{3},\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT)/i.exec(
      text,
    );
  if (httpDateMatch?.[1] !== undefined) {
    const parsed = Date.parse(httpDateMatch[1]);
    if (Number.isFinite(parsed) && parsed > now && parsed - now <= horizonMs) {
      return parsed;
    }
  }

  const clockMatch =
    /(?:resets?(?:\s+at)?|until|after)\s+(\d{1,2})(?::(\d{2}))?[ \t]*(am|pm)?[ \t]*(utc|gmt)?\b/i.exec(
      text,
    );
  if (
    clockMatch?.[1] !== undefined &&
    (clockMatch[2] !== undefined || clockMatch[3] !== undefined)
  ) {
    let hours = Number(clockMatch[1]);
    const minutes = clockMatch[2] !== undefined ? Number(clockMatch[2]) : 0;
    const meridiem = clockMatch[3]?.toLowerCase();
    if (meridiem === 'pm' && hours >= 1 && hours <= 11) hours += 12;
    if (meridiem === 'am' && hours === 12) hours = 0;
    if (hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59) {
      const candidate = new Date(now);
      if (clockMatch[4] !== undefined) {
        candidate.setUTCHours(hours, minutes, 0, 0);
      } else {
        candidate.setHours(hours, minutes, 0, 0);
      }
      if (candidate.getTime() <= now) {
        candidate.setTime(candidate.getTime() + 24 * 60 * 60 * 1000);
      }
      const ts = candidate.getTime();
      if (ts > now && ts - now <= horizonMs) return ts;
    }
  }

  if (MONTHLY_QUOTA_EXHAUSTED_ZH_RE.test(text)) {
    const parts = timeZone !== undefined ? zonedParts(now, timeZone) : null;
    const year = parts !== null ? Number(parts.year) : new Date(now).getFullYear();
    const month = parts !== null ? Number(parts.month) : new Date(now).getMonth() + 1;
    const nextYear = month === 12 ? year + 1 : year;
    const nextMonth = month === 12 ? 1 : month + 1;
    const ts = wallClockMs(timeZone, nextYear, nextMonth, 1, 0, 0, now);
    if (Number.isFinite(ts) && ts > now && ts - now <= horizonMs) return ts;
  }

  return null;
}

const NATURAL_DELAY_RE =
  /(?:try\s+again|retry|wait|resets?)\s+in\s+(?:(\d+)[ \t]*(?:days?|d)\b[ \t]*)?(?:(\d+)[ \t]*(?:hours?|hrs?|hr|h)\b[ \t]*)?(?:(\d+)[ \t]*(?:minutes?|mins?|min|m)\b[ \t]*)?(?:(\d+)[ \t]*(milliseconds?|msecs?|ms|seconds?|secs?|sec|s)\b)?/gi;

function naturalDelayMs(text: string, maxMs: number): number | null {
  for (const natural of text.matchAll(NATURAL_DELAY_RE)) {
    if (natural.slice(1, 5).every((part) => part === undefined)) continue;
    const days = natural[1] !== undefined ? Number(natural[1]) : 0;
    const hours = natural[2] !== undefined ? Number(natural[2]) : 0;
    const minutes = natural[3] !== undefined ? Number(natural[3]) : 0;
    const tail = natural[4] !== undefined ? Number(natural[4]) : 0;
    const tailUnit = natural[5]?.toLowerCase() ?? 's';
    const tailMs =
      tailUnit === 'ms' || tailUnit.startsWith('milli') || tailUnit.startsWith('msec')
        ? tail
        : tail * 1_000;
    const total = days * 86_400_000 + hours * 3_600_000 + minutes * 60_000 + tailMs;
    if (Number.isFinite(total) && total > 0 && total <= maxMs) return total;
  }
  return null;
}

export function parseRetryDelayMs(rawText: string, now = Date.now()): number | null {
  const text = scanFailureText(rawText);
  const msHeader = /retry[ _-]?after[ _-]?ms[ \t:=]+(\d+)\b/i.exec(text);
  if (msHeader?.[1] !== undefined) {
    const ms = Number(msHeader[1]);
    if (Number.isFinite(ms) && ms > 0 && ms <= RETRY_AFTER_MAX_MS) return ms;
  }

  const direct = parseRetryAfterMs(text);
  if (direct !== null) return direct;

  const natural = naturalDelayMs(text, RETRY_AFTER_MAX_MS);
  if (natural !== null) return natural;

  const resetAt = parseQuotaResetAt(text, now);
  if (resetAt !== null) {
    return Math.max(1_000, Math.min(resetAt - now, RETRY_AFTER_MAX_MS));
  }

  return null;
}

export function parseQuotaResetsAtMs(
  rawText: string,
  now = Date.now(),
  timeZone?: string,
): number | null {
  const text = scanFailureText(rawText);
  const absolute = parseQuotaResetAt(text, now, QUOTA_RESUME_MAX_MS, timeZone);
  if (absolute !== null) return absolute;
  const delay = naturalDelayMs(text, QUOTA_RESUME_MAX_MS);
  return delay === null ? null : now + delay;
}

export function parseQuotaResumeMs(
  rawText: string,
  now = Date.now(),
  timeZone?: string,
): number | null {
  const text = scanFailureText(rawText);
  const resetAt = parseQuotaResetAt(text, now, QUOTA_RESUME_MAX_MS, timeZone);
  if (resetAt !== null && resetAt > now) return Math.min(resetAt - now, QUOTA_RESUME_MAX_MS);
  const delay = parseRetryDelayMs(text, now);
  if (delay !== null) return delay;
  return null;
}
