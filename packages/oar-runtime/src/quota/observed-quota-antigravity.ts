import { antigravityQuotaGroupOfModel, type MachineAccountUsageWindow } from '@cairn/shared';

interface AntigravityObservedQuota {
  readonly vendor: 'antigravity';
  readonly windows: readonly MachineAccountUsageWindow[];
  readonly rateLimited?: boolean;
  readonly plan?: string;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const GEMINI_GROUP = 'Gemini Models';
const THIRD_PARTY_GROUP = 'Claude and GPT models';
const NOTICE_RE =
  /(Individual|Third-party) quota reached\. Please(?: switch to Gemini models or)? upgrade your subscription to increase your limits\. Resets in (?=\d)(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?\./u;

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const asNum = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;
const asText = (v: unknown, max = 80): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return s.length > 0 && s.length <= max ? s : undefined;
};
const round1 = (v: number): number => Math.round(Math.max(0, Math.min(100, v)) * 10) / 10;
const usedFromRemaining = (r: number): number =>
  r <= 0 ? 100 : r >= 1 ? 0 : Math.min(99.9, round1((1 - r) * 100));

function normReset(v: unknown): string | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    const d = new Date(v > 1_000_000_000_000 ? v : v * 1000);
    return Number.isFinite(d.getTime()) ? d.toISOString() : undefined;
  }
  if (typeof v === 'string' && v.trim() !== '') {
    const ms = Date.parse(v.trim());
    return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined;
  }
  return undefined;
}

function windowDuration(win: unknown, explicit: unknown): number | undefined {
  const n = asNum(explicit);
  if (n !== null && n > 0) return Math.round(n);
  const tag = asText(win, 32)?.toLowerCase();
  if (tag === '5h') return 5 * HOUR_MS;
  if (tag === 'weekly' || tag === '7d') return WEEK_MS;
  if (tag === 'daily' || tag === '24h') return DAY_MS;
  return undefined;
}

function cleanName(raw: unknown, winTag?: string): string {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const cut = trimmed.length - 'remaining'.length;
    const cleaned =
      trimmed.toLowerCase().endsWith('remaining') &&
      (cut === 0 || /\s/.test(trimmed[cut - 1] ?? ''))
        ? trimmed.slice(0, cut).trimEnd()
        : trimmed;
    if (cleaned !== '') return cleaned;
  }
  return winTag !== undefined ? `${winTag} Limit` : 'Limit';
}

function bucketUsedPercent(b: Record<string, unknown>): number | null {
  const rem = asNum(b.remainingFraction ?? b.remaining_fraction);
  if (rem !== null && rem >= 0 && rem <= 1) return usedFromRemaining(rem);
  const pct = asNum(b.usedPercent ?? b.used_percent);
  if (pct !== null && pct >= 0 && pct <= 100) return round1(pct);
  const ratio = asNum(b.usedRatio ?? b.used_ratio);
  if (ratio !== null && ratio >= 0) return round1(ratio <= 1 ? ratio * 100 : ratio);
  if (b.exhausted === true || b.rateLimited === true || b.rate_limited === true) return 100;
  return null;
}

function groupMeta(
  entry: Record<string, unknown>,
  inherited?: string,
): { groupName?: string; idPrefix?: string; scope?: MachineAccountUsageWindow['scope'] } {
  const group = inherited ?? asText(entry.group ?? entry.modelGroup ?? entry.model_group);
  if (group !== undefined) {
    const low = group.toLowerCase();
    const idPrefix = low.includes('gemini')
      ? 'gemini'
      : low.includes('claude') || low.includes('gpt') || low.includes('3p')
        ? '3p'
        : undefined;
    return {
      groupName: group,
      ...(idPrefix !== undefined ? { idPrefix } : {}),
      scope: { kind: 'models', name: group },
    };
  }
  const model = asText(entry.model ?? entry.modelId ?? entry.model_id);
  if (model === undefined) return {};
  const mapped = antigravityQuotaGroupOfModel(model);
  if (mapped === 'gemini') {
    return {
      groupName: GEMINI_GROUP,
      idPrefix: 'gemini',
      scope: { kind: 'models', name: GEMINI_GROUP },
    };
  }
  if (mapped === '3p') {
    return {
      groupName: THIRD_PARTY_GROUP,
      idPrefix: '3p',
      scope: { kind: 'models', name: THIRD_PARTY_GROUP },
    };
  }
  return { groupName: model, scope: { kind: 'model', name: model } };
}

function parseBucket(
  entry: Record<string, unknown>,
  inheritedGroup?: string,
): MachineAccountUsageWindow | null {
  const usedPercent = bucketUsedPercent(entry);
  if (usedPercent === null) return null;
  const winTag = asText(entry.window, 32);
  const durationMs = windowDuration(winTag, entry.durationMs ?? entry.duration_ms);
  const resetsAt = normReset(
    entry.resetsAt ?? entry.resetTime ?? entry.reset_time ?? entry.resets_at,
  );
  const { groupName, idPrefix, scope } = groupMeta(entry, inheritedGroup);
  const id =
    asText(entry.id, 64) ??
    (idPrefix !== undefined ? `${idPrefix}-${(winTag ?? 'quota').toLowerCase()}` : undefined);
  const baseName = cleanName(entry.name, winTag);
  return {
    ...(id !== undefined ? { id } : {}),
    name: groupName !== undefined ? `${groupName} · ${baseName}` : baseName,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(scope !== undefined ? { scope } : {}),
    usedPercent,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

function findContainer(native: Record<string, unknown>): Record<string, unknown> {
  const meta = asRecord(native._meta);
  const candidates = [
    asRecord(native.quota),
    asRecord(native.quotaInfo),
    asRecord(native.rateLimits),
    asRecord(native.rateLimit),
    asRecord(asRecord(meta?.antigravity)?.quota),
    asRecord(meta?.quota),
    asRecord(asRecord(native.command)?.data),
    asRecord(native.data),
    native,
  ];
  for (const c of candidates) {
    if (
      c !== null &&
      (Array.isArray(c.groups) ||
        Array.isArray(c.buckets) ||
        Array.isArray(c.models) ||
        Array.isArray(c.modelQuotas) ||
        asRecord(c.quotaByModel) !== null ||
        bucketUsedPercent(c) !== null)
    ) {
      return c;
    }
  }
  return native;
}

function parseStructured(native: Record<string, unknown>): AntigravityObservedQuota | null {
  const c = findContainer(native);
  const windows: MachineAccountUsageWindow[] = [];
  let groupCount = 0;
  let exhaustedGroups = 0;
  if (Array.isArray(c.groups)) {
    for (const rawGroup of c.groups) {
      const g = asRecord(rawGroup);
      if (g === null) continue;
      groupCount += 1;
      const gName = asText(g.name);
      let gExhausted = false;
      for (const rawB of Array.isArray(g.buckets) ? g.buckets : []) {
        const b = asRecord(rawB);
        const parsed = b !== null ? parseBucket(b, gName) : null;
        if (parsed === null) continue;
        if (parsed.usedPercent >= 100) gExhausted = true;
        windows.push(parsed);
      }
      if (gExhausted) exhaustedGroups += 1;
    }
  }
  const items: Record<string, unknown>[] = [];
  for (const key of ['buckets', 'models', 'modelQuotas'] as const) {
    if (Array.isArray(c[key])) {
      for (const it of c[key]) {
        const r = asRecord(it);
        if (r !== null) items.push(r);
      }
    }
  }
  const byModel = asRecord(c.quotaByModel);
  if (byModel !== null) {
    for (const [model, raw] of Object.entries(byModel)) {
      const r = asRecord(raw);
      if (r !== null) items.push({ model, ...r });
    }
  }
  for (const it of items) {
    const parsed = parseBucket(it);
    if (parsed !== null) windows.push(parsed);
  }
  if (windows.length === 0) {
    const single = parseBucket(c);
    if (single !== null) windows.push(single);
  }
  const explicitRl =
    typeof c.rateLimited === 'boolean'
      ? c.rateLimited
      : typeof c.rate_limited === 'boolean'
        ? c.rate_limited
        : typeof native.rateLimited === 'boolean'
          ? native.rateLimited
          : undefined;
  const credits = asNum(
    c.remainingCredits ??
      c.remaining_credits ??
      native.remainingCredits ??
      native.remaining_credits,
  );
  let rateLimited = explicitRl;
  if (rateLimited === undefined && groupCount > 0) {
    if (exhaustedGroups === groupCount) {
      if (credits !== null && credits <= 0) rateLimited = true;
    } else {
      rateLimited = false;
    }
  }
  const plan = asText(c.plan ?? native.plan, 64);
  if (windows.length === 0 && rateLimited === undefined) return null;
  return {
    vendor: 'antigravity',
    windows,
    ...(rateLimited !== undefined ? { rateLimited } : {}),
    ...(plan !== undefined ? { plan } : {}),
  };
}

function parseNotice(
  text: string,
  receivedAt: number | undefined,
  standalone: boolean,
): AntigravityObservedQuota | null {
  const m = NOTICE_RE.exec(text);
  if (m === null) return null;
  if (standalone && text.trim() !== `⚠ ${m[0]}`) return null;
  const secs = Number(m[2] ?? 0) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0);
  const base =
    typeof receivedAt === 'number' && Number.isFinite(receivedAt) && receivedAt > 0
      ? receivedAt
      : Date.now();
  const isGemini = m[1] === 'Individual';
  const groupName = isGemini ? GEMINI_GROUP : THIRD_PARTY_GROUP;
  return {
    vendor: 'antigravity',
    windows: [
      {
        id: isGemini ? 'gemini-quota' : '3p-quota',
        name: `${groupName} · Quota`,
        scope: { kind: 'models', name: groupName },
        usedPercent: 100,
        resetsAt: new Date(base + secs * 1000).toISOString(),
      },
    ],
  };
}

export function extractAntigravityObservedQuota(
  type: string,
  body: Record<string, unknown>,
  receivedAt?: number,
): AntigravityObservedQuota | null {
  if (type === 'agent_message_chunk') {
    const events = Array.isArray(body.events) ? body.events : [];
    let text = '';
    for (const ev of events) {
      const r = asRecord(ev);
      if (r?.kind === 'text_delta' && typeof r.text === 'string') text += r.text;
    }
    return text === '' ? null : parseNotice(text, receivedAt, true);
  }
  const native = asRecord(body.native);
  if (native === null) return null;
  if (type === 'error' || type.endsWith('/error')) {
    const errObj = asRecord(native.error);
    const msg =
      (typeof native.message === 'string' ? native.message : undefined) ??
      (typeof native.reason === 'string' ? native.reason : undefined) ??
      (typeof errObj?.message === 'string' ? errObj.message : undefined);
    const fromErr = msg !== undefined ? parseNotice(msg, receivedAt, false) : null;
    if (fromErr !== null) return fromErr;
  }
  return parseStructured(native);
}
