import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

const ROOT = join(import.meta.dirname, '../../..');
const SCANNED = ['apps/server/src', 'apps/daemon/src'];
const DECL = /^(?:export )?(?:const|let) ([A-Za-z_$][\w$]*) = new (Map|Set)\s*[<(]/;

const ALLOWED: Record<string, string> = {
  'apps/server/src/services/integrations/skill-source-store.ts:OS_METADATA_FILES':
    'constant lookup table',
  'apps/server/src/services/integrations/skill-import/update-checks.ts:checksInFlight':
    'dedupes concurrent update checks keyed on skill-sources file path and team; coordinates a filesystem resource',
  'apps/daemon/src/child-env.ts:STRIPPED_ENV_KEYS': 'constant lookup table',
  'apps/daemon/src/local-merge.ts:repoMergeChains':
    'FIFO per-canonical-repository merge lock queues keyed on resolved filesystem repo path; entries delete when idle',
  'apps/daemon/src/live-acts.ts:viewers':
    'live views watching each browser session of this runner process; entries leave when the view closes',
  'apps/daemon/src/browser/agent-browser.ts:ACT_KINDS': 'constant lookup table',
  'apps/daemon/src/browser/agent-browser.ts:SECRET_AUTOCOMPLETE': 'constant lookup table',
  'apps/daemon/src/browser/agent-browser.ts:turns':
    'call order for each thread session of this runner process; entries leave when idle',
  'apps/daemon/src/browser/agent-browser.ts:openedSessions':
    'thread sessions this process opened, closed at shutdown',
  'apps/daemon/src/browser/agent-browser.ts:sessionSecrets':
    'TTL-bounded secret redaction buffers for active headless thread sessions in this daemon process',
  'apps/server/src/db/agent-layer-upgrade.ts:REVIEWER_PERSONAS': 'constant lookup table',
  'apps/server/src/lib/forwarded-origin.ts:FORWARDED_PROTOCOLS': 'constant lookup table',
  'apps/server/src/lib/github-oauth-base.ts:LOOPBACK_HOSTS': 'constant lookup table',
  'apps/server/src/lib/github-token.ts:appFetches':
    'fetcher registry keyed on the app-token socket token; the token identifies the app',
  'apps/server/src/lib/github-token.ts:fallbackCounts': 'process metrics counters',
  'apps/server/src/lib/local-source.ts:caseFoldingCache':
    'whether a volume folds case is a filesystem fact shared by every instance',
  'apps/server/src/lib/remote-routes.ts:WILDCARD_HOSTS': 'constant lookup table',
  'apps/server/src/lib/token-auth.ts:READ_METHODS': 'constant lookup table',
  'apps/server/src/services/machines/browser-vault.ts:dispatchSecretGrants':
    'in-flight single-use secret dispatch grants keyed on unique callIds; cleared via dropBrowserSecretGrants() in dropComputerWaiters',
  'apps/server/src/services/machines/browser-vault.ts:callRedactionValues':
    'in-flight call-scoped secret redaction buffers keyed on unique callIds; cleared via dropBrowserSecretGrants() in dropComputerWaiters',
  'apps/server/src/services/coordinator/cairn-docs-search.ts:indexCache':
    'read-only filesystem docs index cache keyed on resolved rootDir; shared across instances',
  'apps/server/src/services/coordinator/coordinator-turn-capture.ts:liveCaptures':
    'in-server coordinator capture registry keyed on unique stepIds; the coordinator is a process-level singleton',
  'apps/server/src/services/im/slack.ts:AUTH_ERRORS': 'constant lookup table',
  'apps/server/src/services/im/slack.ts:LINK_NODE_TYPES': 'constant lookup table',
  'apps/server/src/services/im/slack.ts:PERMANENT_ERRORS': 'constant lookup table',
  'apps/server/src/services/machines/account-model-ineligibility.ts:ineligibleUntilByKey':
    'TTL-bounded model ineligibility cache keyed on unique machineId+vendor+accountId+model; cleared via clearAccountModelIneligibility()',
  'apps/server/src/services/machines/machine-deps.ts:DEFERRED_SIGNALS': 'constant lookup table',
  'apps/server/src/services/integrations/mcp-icons.ts:ICON_TYPES': 'constant lookup table',
  'apps/server/src/services/integrations/mcp-package.ts:SCRIPT_RUNNERS': 'constant lookup table',
  'apps/server/src/services/integrations/mcp-package.ts:NOT_A_PACKAGE': 'constant lookup table',
  'apps/server/src/services/integrations/mcp-package.ts:NPX_VALUE_FLAGS': 'constant lookup table',
  'apps/server/src/services/integrations/mcp-package.ts:UVX_VALUE_FLAGS': 'constant lookup table',
  'apps/server/src/services/integrations/mcp-package.ts:DOCKER_VALUE_FLAGS':
    'constant lookup table',
  'apps/server/src/services/integrations/mcp-paste-shell.ts:CAIRN_MANAGED_MCP_PROGRAMS':
    'constant lookup table',
  'apps/server/src/services/integrations/mcp-paste-formats.ts:CURL_VALUE_FLAGS':
    'constant lookup table',
  'apps/server/src/services/integrations/mcp-paste-shell.ts:FORBIDDEN_INLINE_EXEC_FLAGS':
    'constant lookup table',
  'apps/server/src/services/memory/memory-edit.ts:CONTINUABLE_STATUSES': 'constant lookup table',
  'apps/server/src/services/memory/memory-index.ts:GENERIC_QUERY_WORDS': 'constant lookup table',
  'apps/server/src/services/memory/memory-multihop.ts:GENERIC_BRIDGE_WORDS':
    'constant lookup table',
  'apps/server/src/services/providers/model-liveness.ts:catalogCache':
    'probe cache keyed on teamId+provider; teamIds are unique per database',
  'apps/server/src/services/providers/model-liveness.ts:minProbeCache':
    'same teamId-keyed probe cache',
  'apps/server/src/services/providers/model-liveness.ts:catalogAttemptAt':
    'same teamId+provider-keyed catalog refresh attempt timestamps',
  'apps/server/src/services/providers/model-liveness.ts:inFlightCatalogRefreshes':
    'same teamId+provider-keyed single-flight catalog refresh deduplication',
  'apps/server/src/services/providers/model-liveness.ts:cacheKeyGenerations':
    'same teamId+provider-keyed cache invalidation generation counters',
  'apps/server/src/services/providers/model-liveness.ts:teamGenerations':
    'same teamId-keyed cache invalidation generation counters',
  'apps/server/src/services/oar/oar-stream-tail-cache.ts:tailCache':
    'bounded LRU stat-validated cache of OAR .jsonl stream tails keyed on resolved filesystem path',
  'apps/server/src/services/oar/oar-session-meta-cache.ts:metaCache':
    'bounded LRU stat-validated cache of OAR .meta.json session metadata keyed on resolved filesystem path',
  'apps/server/src/services/tasks/todo-read.ts:TERMINAL_SESSION_STATUSES': 'constant lookup table',
  'apps/server/src/services/integrations/skill-source-store.ts:skillSourcesCache':
    'bounded LRU stat-validated cache of skill-sources.json files keyed on resolved filesystem path',
  'apps/server/src/services/integrations/skills-discovery.ts:skillScanCache':
    'bounded LRU stat-validated cache of local skill directory scans keyed on resolved filesystem path',
  'apps/server/src/services/integrations/skills-integrity.ts:skillHashCache':
    'bounded LRU stat-validated cache of skill directory content digests keyed on resolved filesystem path',
  'apps/server/src/services/notifications/push.ts:GONE_STATUSES': 'constant lookup table',
  'apps/server/src/services/tasks/thread-pr.ts:PASSING_CONCLUSIONS': 'constant lookup table',
  'apps/server/src/services/oar/worker-dispatch-presence-and-quota.ts:lastRunnerBootId':
    'per-machine last-seen runner bootId keyed on unique machineId for reconnect reconciliation',
  'apps/server/src/services/oar/worker-dispatch-followup-store.ts:SETTLED_OAR_FOLLOWUP_STATUSES':
    'constant lookup table',
  'apps/server/src/services/oar/worker-dispatch-followup-store.ts:pendingOarInputs':
    'in-flight runner input ack waiters keyed on unique inputId; cleared on settle or timeout',
  'apps/server/src/services/oar/oar-worker-wake-coalesce.ts:pendingCoalesceTimers':
    'per-thread sibling-active coalesce debounce timers keyed on unique threadIds; cleared on flush and by clearWorkerWakeCoalesceTimers()',
  'apps/server/src/routes/helpers.ts:SINGLETON_INSTANCE_ALIASES': 'constant lookup table',
  'apps/server/src/routes/oar-streams/provider-failure.ts:TEARDOWN_ERROR_EVENTS':
    'constant lookup table',
  'apps/server/src/services/oar/oar-pi-turn-lock-extension.ts:PASSTHROUGH_TOOLS':
    'constant lookup table inside the generated extension source',
  'apps/server/src/services/oar/oar-stream-compact.ts:PRESERVED_METADATA_KEYS':
    'constant lookup table',
  'apps/server/src/services/integrations/connector-url-safety.ts:BLOCKED_HOSTNAMES':
    'constant lookup table',
  'apps/server/src/services/integrations/connector-broker.ts:SENSITIVE_HEADER_NAMES':
    'constant lookup table',
  'apps/server/src/services/integrations/mcp-paste-shell.ts:DIRECT_COMMAND_EXECUTABLES':
    'constant lookup table',
  'apps/server/src/services/integrations/mcp-paste-shell.ts:FORBIDDEN_SHELL_EXECUTABLES':
    'constant lookup table',
  'apps/server/src/services/integrations/mcp-paste-shell.ts:FORBIDDEN_SHELL_FLAGS':
    'constant lookup table',
  'apps/server/src/services/integrations/mcp-paste-normalize.ts:SENSITIVE_HEADER_KEYS':
    'constant lookup table',
  'apps/server/src/services/integrations/mcp-paste-normalize.ts:SENSITIVE_QUERY_KEYS':
    'constant lookup table',
  'apps/server/src/services/providers/automatic-account-switch.ts:pendingAutomaticSwitches':
    'in-flight automatic account switch states keyed on unique sessionId:runEpoch; cleared on settle',
  'apps/server/src/services/providers/account-circuit-breaker.ts:manualSelectionSeqByScope':
    'monotonic manual account selection counters keyed on unique teamId:machineId:vendor',
  'apps/server/src/services/providers/account-circuit-breaker.ts:settingDisableSeqByTeam':
    'monotonic automatic-switch disable counters keyed on unique teamId',
  'apps/server/src/services/providers/account-circuit-breaker.ts:turnAttempts':
    'per-turn account switch attempt counters keyed on unique turnKey; pruned on reset',
  'apps/server/src/services/providers/account-circuit-breaker.ts:vendorBreakers':
    'per-vendor anti-ping-pong circuit breaker timestamps keyed on unique teamId:vendor:quotaGroup',
  'apps/server/src/services/machines/account-pool-routing.ts:swrrCursors':
    'in-memory SWRR routing cursors keyed on unique machineId:vendor:quotaGroup; pruned on account deletion',
  'apps/server/src/services/oar/worker-artifact-check.ts:DIAGRAM_EXTS': 'constant lookup table',
  'apps/server/src/services/oar/worker-artifact-check.ts:RASTER_IMAGE_EXTS':
    'constant lookup table',
  'apps/server/src/services/oar/worker-artifact-check.ts:HTML_EXTS': 'constant lookup table',
  'apps/server/src/services/oar/worker-artifact-check.ts:SLIDES_EXTS': 'constant lookup table',
  'apps/server/src/services/oar/worker-artifact-check.ts:SPREADSHEET_EXTS': 'constant lookup table',
  'apps/server/src/services/oar/worker-artifact-check.ts:DOCUMENT_EXTS': 'constant lookup table',
  'apps/server/src/services/oar/worker-artifact-check.ts:DATA_EXTS': 'constant lookup table',
  'apps/server/src/services/integrations/mcp-http-transport.ts:detectedProtocolByUrl':
    'Bounded (max 256) process-wide cache of detected Streamable HTTP vs legacy SSE protocol per normalized external MCP URL',
  'apps/server/src/services/machines/machine-account-quota-ensure-fresh.ts:preParkProbeLastAtByKey':
    'coalesces concurrent pre-park Antigravity quota probes per (teamId, model) for 60s across the server process; prunes entries older than 10 min once over 512 keys',
};

function sources(dir: string): string[] {
  const base = join(ROOT, dir);
  const out: string[] = [];
  const walk = (at: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(path);
    }
  };
  walk(base);
  return out;
}

describe('module-level mutable state stays per-instance', () => {
  test('every top-level new Map(/new Set( in server and daemon sources is allowlisted', () => {
    const found = new Map<string, string>();
    for (const dir of SCANNED) {
      for (const file of sources(dir)) {
        const rel = file.slice(ROOT.length + 1);
        readFileSync(file, 'utf8')
          .split('\n')
          .forEach((line, index) => {
            const match = DECL.exec(line);
            if (match !== null) {
              const key = `${rel}:${match[1]}`;
              found.set(key, `${rel}:${index + 1} declares ${match[1]}`);
            }
          });
      }
    }
    const unlisted = [...found.keys()].filter((key) => !(key in ALLOWED));
    const stale = Object.keys(ALLOWED).filter((key) => !found.has(key));
    const emptyReasons = Object.entries(ALLOWED)
      .filter(([, reason]) => reason.trim() === '')
      .map(([key]) => key);
    expect(
      unlisted,
      `new module-level Map/Set without an allowlist reason:\n${unlisted
        .map((key) => `  ${found.get(key)}`)
        .join(
          '\n',
        )}\nPer-instance state belongs in AppContext, a factory, or an instance-keyed WeakMap; add an entry only if it is genuinely process-wide, with a reason.`,
    ).toEqual([]);
    expect(
      stale,
      `allowlist entries that no longer match a declaration:\n${stale.join('\n')}`,
    ).toEqual([]);
    expect(emptyReasons, 'allowlist entries must carry a reason').toEqual([]);
  });
});
