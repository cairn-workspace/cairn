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

export function expandCaseEntriesWithDistractors(testCase: MemoryEvalCase): MemoryEntrySeed[] {
  if (!isReadDimension(testCase.dimension)) return [...testCase.entries];
  const count = testCase.distractorCount ?? 0;
  if (count <= 0) return [...testCase.entries];
  const existingIds = new Set(testCase.entries.map((entry) => entry.id));
  const seed = fnv1aHash(testCase.id);
  const startMs = anchorTimestampMs(testCase.entries) - 14 * 86_400_000;
  const distractors: MemoryEntrySeed[] = [];
  for (let i = 0; i < count; i += 1) {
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
  return [...testCase.entries, ...distractors];
}
