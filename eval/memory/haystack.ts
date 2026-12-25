import { isReadDimension, type MemoryEntrySeed, type MemoryEvalCase } from './schema.js';

const DISTRACTOR_TEMPLATES: readonly string[] = [
  'Weekly standup for the catalog indexer moved to Wednesday morning.',
  'Rotated the sandbox webhook secret for the marketing preview environment.',
  'Archival cron job for telemetry parquet files runs every Sunday at 02:30 UTC.',
  'Frontend storybook build uses Node 24 LTS with frozen lockfile caching.',
  'Updated the Grafana latency panel threshold for checkout webhooks to 450ms.',
  'Renewed the wildcard TLS certificate for internal preview subdomains.',
  'Added rate-limit headers to the public changelog RSS endpoint.',
  'Switched the documentation site syntax highlighter to Shiki dark-plus.',
  'Scheduled maintenance window for the staging Redis cache cluster on Friday.',
  'Trimmed stale Docker buildx cache layers on the Linux ARM runner.',
  'Documented the onboarding checklist for external design contractors.',
  'Enabled Brotli compression on static SVG icons served from the CDN.',
  'Replaced the legacy CSV exporter in the analytics dashboard with streaming JSONL.',
  'Pinned Playwright browser binaries to match the CI container digest.',
  'Reviewed quarterly cloud egress spend across object storage buckets.',
  'Added exponential backoff to the Slack notification retry worker.',
  'Migrated internal status page health probes to 30-second intervals.',
  'Cleaned up merged feature branches older than 45 days in the docs repo.',
  'Configured automatic log rotation at 100 MB for the local proxy daemon.',
  'Verified dark-mode contrast ratios on secondary form helper captions.',
  'Drafted release notes for the patch bumping SQLite WAL autocheckpoint.',
  'Audited third-party npm packages for unused transitive dependencies.',
  'Moved integration fixture seeds into deterministic JSON snapshots.',
  'Updated the keyboard shortcut cheatsheet modal to list quick-switcher bindings.',
  'Benchmarked startup cold-boot latency on Apple Silicon laptops.',
  'Refactored pagination cursors in the audit log viewer to opaque base64 tokens.',
  'Added healthcheck liveness endpoint for the background thumbnail worker.',
  'Normalized timezone abbreviations in exported calendar ICS invitations.',
  'Set up automated link-checking on markdown guides inside the handbook.',
  'Verified backup restore checksums against the cold-archive manifest.',
];

const QUERY_STOPWORDS = new Set([
  'what',
  'which',
  'when',
  'where',
  'does',
  'did',
  'should',
  'could',
  'would',
  'have',
  'has',
  'been',
  'were',
  'will',
  'that',
  'this',
  'with',
  'from',
  'into',
  'about',
  'among',
  'between',
  'during',
  'before',
  'after',
  'more',
  'most',
  'current',
  'currently',
  'exact',
  'only',
  'keep',
  'mind',
  'must',
  'there',
  'their',
  'they',
  'owner',
  'first',
  'latest',
  'last',
  'many',
  'much',
  'days',
  'minutes',
  'date',
  'time',
  'used',
  'uses',
  'listen',
  'lives',
  'live',
  'located',
  'runs',
  'happen',
  'happened',
  'recently',
  'approved',
  'applies',
  'apply',
  'both',
  'for',
  'the',
  'and',
  'are',
  'how',
  'who',
]);

const DECOY_ENVS = ['qa-sandbox', 'preview-eu', 'shadow-v2', 'legacy-dr', 'canary-west'];
const DECOY_PORTS = ['6041', '7120', '7880', '8240', '8610', '9188', '9315'];
const DECOY_OWNERS = ['Devon', 'Sora', 'Kenji', 'Nadia', 'Gavin', 'Taro'];
const DECOY_DATES = ['2026-08-19', '2026-09-07', '2026-10-04', '2026-11-02'];
const CJK_CHUNK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{2,}/gu;
const ASCII_TOKEN_RE = /[a-z0-9][a-z0-9._-]{2,}/gi;

const HARD_NEGATIVE_TEMPLATES: ReadonlyArray<
  (terms: readonly string[], env: string, port: string, owner: string, date: string) => string
> = [
  (terms, env, port, owner, date) =>
    `QA mirror note (${date}): ${terms.join(' ')} in ${env} uses decoy listener ${port} owned by ${owner}.`,
  (terms, env, port, owner, date) =>
    `Legacy archive (${date}): old ${terms.join(' ')} runbook for ${env} referenced ${owner} and slot ${port}, not production.`,
  (terms, env, port, owner, date) =>
    `Sandbox triage (${date}): ${owner} tested ${terms.join(' ')} failover on ${env} using temporary endpoint ${port}.`,
  (terms, env, port, owner, date) =>
    `Shadow benchmark (${date}): ${terms.join(' ')} replay in ${env} logged synthetic value ${port} for ${owner}.`,
  (terms, env, port, owner, date) =>
    `历史演练记录（${date}）：${terms.join(' ')} 在 ${env} 沙箱环境曾由 ${owner} 临时使用端口 ${port}（非当前正式配置）。`,
];

function fnv1aHash(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function anchorTimestampMs(entries: readonly MemoryEntrySeed[]): number {
  let minMs = Number.POSITIVE_INFINITY;
  for (const entry of entries) {
    const parsed = Date.parse(entry.timestamp);
    if (Number.isFinite(parsed) && parsed < minMs) minMs = parsed;
  }
  return Number.isFinite(minMs) ? minMs : Date.UTC(2026, 9, 1, 8, 0, 0);
}

function latestTimestampMs(entries: readonly MemoryEntrySeed[]): number {
  let maxMs = Number.NEGATIVE_INFINITY;
  for (const entry of entries) {
    const parsed = Date.parse(entry.timestamp);
    if (Number.isFinite(parsed) && parsed > maxMs) maxMs = parsed;
  }
  return Number.isFinite(maxMs) ? maxMs : Date.UTC(2026, 10, 15, 8, 0, 0);
}

export function extractQueryTokens(query: string): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const norm = query.normalize('NFKC');
  for (const match of norm.matchAll(ASCII_TOKEN_RE)) {
    const tok = match[0].toLowerCase();
    if (tok.length < 3 || QUERY_STOPWORDS.has(tok) || seen.has(tok)) continue;
    seen.add(tok);
    tokens.push(tok);
  }
  for (const match of norm.matchAll(CJK_CHUNK_RE)) {
    const chunk = match[0];
    for (let i = 1; i < chunk.length; i += 1) {
      const bi = `${chunk[i - 1]}${chunk[i]}`;
      if (seen.has(bi)) continue;
      seen.add(bi);
      tokens.push(bi);
      if (tokens.length >= 16) return tokens;
    }
  }
  return tokens;
}

function collidesWithExpectedAnswers(text: string, testCase: MemoryEvalCase): boolean {
  const lower = text.toLowerCase();
  const guards = [
    ...testCase.mustIncludeAny,
    ...(testCase.mustIncludeAll?.flat() ?? []),
    ...testCase.mustNotInclude,
  ]
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length >= 3);
  return guards.some((needle) => lower.includes(needle));
}

function hardNegativeCountFor(totalDistractors: number): number {
  if (totalDistractors < 12) return 0;
  return Math.min(8, Math.max(5, Math.floor(totalDistractors / 10)));
}

export function isHardNegativeId(id: string): boolean {
  return id.startsWith('hn-');
}

export function buildHardNegativeEntries(
  testCase: MemoryEvalCase,
  count: number,
  existingIds: Set<string>,
  seed: number,
  latestMs: number,
): MemoryEntrySeed[] {
  if (count <= 0) return [];
  const qTokens = extractQueryTokens(testCase.query);
  if (qTokens.length === 0) return [];
  const entries: MemoryEntrySeed[] = [];
  for (let i = 0; i < count; i += 1) {
    const pickedTerms: string[] = [];
    const span = i % 2 === 0 ? Math.min(2, qTokens.length) : 1;
    for (let k = 0; k < span; k += 1) {
      const tok = qTokens[(seed + i + k) % qTokens.length];
      if (tok && !pickedTerms.includes(tok)) pickedTerms.push(tok);
    }
    const env = DECOY_ENVS[(seed + i * 3) % DECOY_ENVS.length] ?? DECOY_ENVS[0] ?? 'qa-sandbox';
    const rawPort = DECOY_PORTS[(seed + i * 5) % DECOY_PORTS.length] ?? '8610';
    const owner = DECOY_OWNERS[(seed + i * 2) % DECOY_OWNERS.length] ?? 'Devon';
    const date = DECOY_DATES[(seed + i) % DECOY_DATES.length] ?? '2026-10-04';
    const tpl =
      HARD_NEGATIVE_TEMPLATES[(seed + i) % HARD_NEGATIVE_TEMPLATES.length] ??
      HARD_NEGATIVE_TEMPLATES[0];
    let text = tpl ? tpl(pickedTerms, env, rawPort, owner, date) : '';
    if (collidesWithExpectedAnswers(text, testCase)) {
      text = `Unrelated sandbox reference (${date}): ${pickedTerms.slice(0, 2).join(' ')} mock fixture #${i + 1} in ${env}.`;
    }
    let candidateId = `hn-${String(i + 1).padStart(3, '0')}`;
    let suffix = 1;
    while (existingIds.has(candidateId)) {
      candidateId = `hn-${String(i + 1).padStart(3, '0')}-${suffix}`;
      suffix += 1;
    }
    existingIds.add(candidateId);
    const tsMs = latestMs - (count - i) * 3_600_000;
    entries.push({
      id: candidateId,
      sessionId: `hardneg-s${String(i + 1).padStart(2, '0')}`,
      timestamp: new Date(tsMs).toISOString(),
      text,
    });
  }
  return entries;
}

export function expandCaseEntriesWithDistractors(testCase: MemoryEvalCase): MemoryEntrySeed[] {
  if (!isReadDimension(testCase.dimension)) return [...testCase.entries];
  const count = testCase.distractorCount ?? 0;
  if (count <= 0) return [...testCase.entries];
  const existingIds = new Set(testCase.entries.map((entry) => entry.id));
  const seed = fnv1aHash(testCase.id);
  const startMs = anchorTimestampMs(testCase.entries) - 14 * 86_400_000;
  const hardNegs = buildHardNegativeEntries(
    testCase,
    hardNegativeCountFor(count),
    existingIds,
    seed,
    latestTimestampMs(testCase.entries),
  );
  const backgroundCount = Math.max(0, count - hardNegs.length);
  const distractors: MemoryEntrySeed[] = [];
  for (let i = 0; i < backgroundCount; i += 1) {
    let candidateId = `hs-${String(i + 1).padStart(3, '0')}`;
    let suffix = 1;
    while (existingIds.has(candidateId)) {
      candidateId = `hs-${String(i + 1).padStart(3, '0')}-${suffix}`;
      suffix += 1;
    }
    existingIds.add(candidateId);
    const templateIdx = (seed + i * 7) % DISTRACTOR_TEMPLATES.length;
    const baseText = DISTRACTOR_TEMPLATES[templateIdx] ?? DISTRACTOR_TEMPLATES[0] ?? '';
    const cycle = Math.floor(i / DISTRACTOR_TEMPLATES.length);
    const text = cycle === 0 ? baseText : `${baseText} (cycle ${cycle + 1}, batch #${i + 1})`;
    const tsMs = startMs + i * 6 * 3_600_000;
    distractors.push({
      id: candidateId,
      sessionId: `haystack-s${String((i % 50) + 1).padStart(2, '0')}`,
      timestamp: new Date(tsMs).toISOString(),
      text,
    });
  }
  return [...testCase.entries, ...hardNegs, ...distractors];
}
