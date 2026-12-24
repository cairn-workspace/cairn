const MS_PER_DAY = 86_400_000;

export function parseClockSkewOffsetMs(env = process.env) {
  const rawMs = env.CAIRN_CLOCK_SKEW_MS;
  if (rawMs !== undefined && rawMs.trim() !== '') {
    const parsed = Number(rawMs);
    if (!Number.isFinite(parsed)) {
      throw new Error(`invalid CAIRN_CLOCK_SKEW_MS: ${rawMs}`);
    }
    return Math.trunc(parsed);
  }
  const rawDays = env.CAIRN_CLOCK_SKEW_DAYS;
  if (rawDays !== undefined && rawDays.trim() !== '') {
    const parsed = Number(rawDays);
    if (!Number.isFinite(parsed)) {
      throw new Error(`invalid CAIRN_CLOCK_SKEW_DAYS: ${rawDays}`);
    }
    return Math.trunc(parsed * MS_PER_DAY);
  }
  return 0;
}

export function installClockSkew(offsetMs) {
  if (!Number.isFinite(offsetMs) || offsetMs === 0) return false;
  const OriginalDate = globalThis.Date;
  if (OriginalDate.__cairnClockSkewInstalled === true) return false;
  const shiftedNow = () => OriginalDate.now() + offsetMs;

  function ShiftedDate(...args) {
    if (new.target === undefined) {
      return new OriginalDate(shiftedNow()).toString();
    }
    if (args.length === 0) {
      return new OriginalDate(shiftedNow());
    }
    return Reflect.construct(OriginalDate, args, new.target);
  }

  ShiftedDate.prototype = OriginalDate.prototype;
  Object.setPrototypeOf(ShiftedDate, OriginalDate);
  ShiftedDate.now = shiftedNow;
  ShiftedDate.parse = OriginalDate.parse.bind(OriginalDate);
  ShiftedDate.UTC = OriginalDate.UTC.bind(OriginalDate);
  Object.defineProperty(ShiftedDate, '__cairnClockSkewInstalled', { value: true });

  globalThis.Date = ShiftedDate;
  return true;
}

installClockSkew(parseClockSkewOffsetMs(process.env));
