import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, '..');
export const E2E_PREFIX = 'apps/web/e2e/';
export const I18N_EN_PATH = 'apps/web/src/i18n/en.ts';
export const DEPENDENCY_FILES = ['pnpm-lock.yaml', 'pnpm-workspace.yaml'];
const SNAPSHOT_DIR = /^apps\/web\/e2e\/([^/]+\.spec\.ts)-snapshots\//;

const BOARD = [
  'menu-keys',
  'board-',
  'chip-',
  'notify-',
  'home-composer',
  'footer-',
  'dead-',
  'shell-',
  'visual-',
  'queued-action',
  'elevation-',
  'paper-board-',
  'quota-wait-board',
  'ticket-cost',
  'accent-typo',
  'empty-review-closeout',
  'info-card-report',
  'made-',
  'live-project-name',
  'shadcn-primitives',
  'storage-unavailable',
  'mobile-narrow',
  'chief-home-',
  'skill-learning',
  'tray-awake',
  'chief-project-pick',
  'first-run-',
  'task-panel',
  'start-task-echo',
  'thread-route-override',
  'route-override-capabilities',
  'task-send-dead-turn',
  'card-corner-clipping',
  'usage-popover-icons',
  'no-layout-shift',
  'loading-ux-and-zero-reload',
  'web-vitals-perf',
  'unified-side-panel',
  'hc-terminal',
];
const SIDEBAR = [
  'usage-page',
  'desktop-update',
  'search-syntax-palette',
  'menu-keys',
  'settings-',
  'sidebar-',
  'collapse-',
  'visual-',
  'theme-',
  'user-menu-',
  'avatar-',
  'shell-',
  'accent-typo',
  'attachment-strip',
  'cds-sidebar',
  'composer-paste',
  'live-project-name',
  'registry-focus-ring',
  'shadcn-primitives',
  'storage-unavailable',
  'mobile-narrow',
];
const SIDEBAR_BESIDE_PANEL = [
  'chief-home-side-chat',
  'chief-home-tasks-panel',
  'chief-home-header-width',
  'chief-home-questions',
  'chief-draft-persist',
  'unified-side-panel',
  'project-conversation',
  'coordinator-entry',
  'paper-sidebar',
  'hotkeys',
  'home-composer-typing-readiness',
];
const DETAIL = [
  'menu-keys',
  'composer-tool-tips',
  'detail-',
  'chat-',
  'transcript-',
  'diff-full-file',
  'plan-diff-full-file',
  'reject-',
  'merge-',
  'rerun-',
  'escape-',
  'spec-brief-',
  'spinner-',
  'coordinator-entry',
  'chief-home-',
  'skill-learning',
  'chief-project-pick',
  'chief-stream-markdown',
  'mermaid-',
  'composer-wire-reject',
  'composer-history',
  'user-menu-',
  'phase-chip-words',
  'queued-action',
  'elevation-',
  'ticket-cost',
  'accent-typo',
  'attachment-strip',
  'avatar-initial',
  'cds-composer',
  'cds-dialogs',
  'cds-transcript',
  'checkbox-unified',
  'composer-inline-mention',
  'composer-paste',
  'diff-word-highlight',
  'empty-review-closeout',
  'info-card-report',
  'live-agent-model-line',
  'live-project-name',
  'persona-verify',
  'review-dialog-list',
  'registry-focus-ring',
  'review-reject',
  'spec-flow',
  'thinking-row-truncate',
  'hotkeys-ready',
  'mobile-narrow',
  'task-panel',
  'start-task-echo',
  'thread-route-override',
  'route-override-capabilities',
  'task-send-dead-turn',
  'card-corner-clipping',
  'usage-popover-icons',
  'no-layout-shift',
  'loading-ux-and-zero-reload',
  'web-vitals-perf',
];
const CHIEF = [
  'composer-tool-tips',
  'run-trace',
  'compaction-divider',
  'chief-',
  'archived-channel-',
  'start-task-echo',
  'home-composer',
  'composer-wire-reject',
  'send-stays-in-thread',
  'elevation-',
  'attachment-strip',
  'page-scroll',
  'shadcn-primitives',
  'storage-unavailable',
  'hotkeys-ready',
  'mobile-narrow',
  'task-panel',
  'card-corner-clipping',
  'usage-popover-icons',
  'no-layout-shift',
  'loading-ux-and-zero-reload',
  'web-vitals-perf',
  'unified-side-panel',
  'hc-terminal',
];
const AGENT = [
  'menu-keys',
  'agent-',
  'team-create-agent',
  'registry-focus-ring',
  'task-panel',
  'chief-home-digest',
];
export const LIVE_SERVER = [
  'account-release-removal',
  'token-gate',
  'live-server-',
  'multi-tab-streams',
  'agent-fallback-models',
  'frequent-model-',
  'task-send-dead-turn',
];
const OVERLAY = [
  'menu-keys',
  'home-composer',
  'mention-',
  'token-gate',
  'overlay-',
  'escape-',
  'composer-wire-reject',
  'dead-',
  'dialog-',
  'project-settings-delete',
  'hotkeys',
  'detail-queued-exit',
  'accent-typo',
  'attachment-strip',
  'composer-inline-mention',
  'composer-paste',
  'live-project-name',
  'review-reject',
  'storage-unavailable',
  'thread-route-override',
  'route-override-capabilities',
  'task-send-dead-turn',
  'chief-composer-',
];
const OVERLAYS = [
  'chip-',
  'hotkeys',
  'search-',
  'plan-diff-full-file',
  'phase-chip-words',
  'cds-dialogs',
  'diff-word-highlight',
  'live-agent-model-line',
  'live-project-name',
  'shadcn-primitives',
  'mobile-narrow',
];
const PAGES = [
  'menu-keys',
  'project-',
  'file-viewer',
  'segmented-',
  'dialog-',
  'schedules-',
  'phase-chip-words',
  'accent-typo',
  'page-scroll',
  'registry-focus-ring',
  'mobile-narrow',
  'task-panel',
  'no-layout-shift',
  'loading-ux-and-zero-reload',
  'web-vitals-perf',
];
const RESOURCES = [
  'menu-keys',
  'settings-',
  'machine-',
  'machines-',
  'agent-settings-row-label',
  'provider-',
  'providers-',
  'secret-',
  'skills-',
  'title-',
  'segmented-',
  'dialog-',
  'devin-',
  'antigravity-',
  'checkbox-unified',
  'registry-focus-ring',
  'skill-import',
  'skill-learning',
  'task-panel',
  'rapid-input-',
  'no-layout-shift',
  'loading-ux-and-zero-reload',
  'web-vitals-perf',
  'hc-machine-and-harness',
];
export const SHARED_SURFACE_ONLY = [
  'cds-motion',
  'motion-quiet',
  'button-press',
  'button-press-contrast',
  'color-freeze',
  'fluid-motion',
  'fixture-mode-chip',
  'orientation-variants',
  'shared-controls-a11y',
];
const SECONDARY = ['title-', 'shell-', 'segmented-'];

export const FILE_RULES = new Map([
  [
    'apps/web/src/components/chat/notice-line.tsx',
    ['notice-line-', 'chief-turn-error', 'quota-wait-board', 'chat-'],
  ],
  [
    'apps/web/src/components/chat/message-bubble.tsx',
    [
      'chat-code-highlight-',
      'chief-reply-bubbles',
      'chief-stream-markdown',
      'chief-message-',
      'chat-',
    ],
  ],
  ['apps/web/src/components/thread/pr-card.tsx', ['pr-card', 'thread-pr-panel']],
  ['apps/web/src/components/thread/pr-card-model.ts', ['pr-card', 'thread-pr-panel']],
  ['apps/web/src/components/thread/pr-link.tsx', ['thread-pr-panel']],
  ['apps/web/src/components/thread/pr-list.tsx', ['thread-pr-panel']],
  ['apps/web/src/components/thread/pr-panel-model.ts', ['thread-pr-panel']],
  ['apps/web/src/board/thread-pr-panel.tsx', ['thread-pr-panel']],
  ['apps/web/src/design/components-overlays.tsx', ['menu-keys', 'shadcn-primitives']],
  [
    'apps/web/src/components/menu-keys.tsx',
    ['menu-keys', 'detail-archive', 'dead-buttons', 'hotkeys', 'sidebar-'],
  ],
  ['apps/web/src/components/key-hint.tsx', ['menu-keys', 'hotkeys', 'sidebar-', 'board-shell']],
  [
    'apps/web/src/components/shell/sidebar-nav-row.tsx',
    ['menu-keys', 'sidebar-', 'cds-sidebar', 'paper-sidebar'],
  ],
  ['apps/web/src/overlay/status-menu.tsx', [...OVERLAYS, ...DETAIL]],
  ['apps/web/src/overlay/gesture-machine.ts', OVERLAYS],
  ['apps/web/src/overlay/hotkeys.ts', OVERLAYS],
  ['apps/web/src/overlay/plan-dropdown.tsx', OVERLAYS],
  ['apps/web/src/overlay/search-panel.tsx', OVERLAYS],
  ['apps/web/src/board/sidebar.tsx', SIDEBAR],
  ['apps/web/src/components/side-panel.tsx', ['unified-side-panel', 'chief-home-tasks-panel']],
  [
    'apps/web/src/components/side-panel-width.ts',
    ['unified-side-panel', 'chief-home-tasks-panel', 'chief-home-side-chat'],
  ],
  ['apps/web/src/board/desktop-update.tsx', SIDEBAR],
  ['apps/web/src/routes/usage-page.tsx', ['usage-page', 'usage-popover-icons']],
  ['apps/web/src/board/app-sidebar.tsx', [...SIDEBAR, ...SIDEBAR_BESIDE_PANEL]],
  ['apps/web/src/routes/board-page.tsx', BOARD],
  ['apps/web/src/routes/todo-detail-page.tsx', DETAIL],
  [
    'apps/web/src/routes/account-page.tsx',
    [
      'account-',
      'local-api-settings',
      'team-attribution-',
      'user-menu-',
      'cds-density',
      'push-device-switch',
      'no-layout-shift',
      'web-vitals-perf',
    ],
  ],
  ['apps/web/src/routes/remote-access-page.tsx', ['remote-webrtc']],
  ['apps/web/src/resources/webrtc-remote-section.tsx', ['remote-webrtc']],
  ['apps/web/src/resources/host-change-dialog.tsx', ['desktop-host', 'first-run-setup']],
  ['apps/web/src/resources/remote-host.ts', ['desktop-host', 'first-run-setup', 'remote-webrtc']],
  ['apps/web/src/lib/webrtc-transport.ts', ['remote-webrtc']],
  ['apps/web/src/lib/webrtc-recovery.ts', ['remote-webrtc']],
  ['apps/web/src/lib/webrtc-session.ts', ['remote-webrtc']],
  ['apps/web/src/routes/agent-model-select.tsx', AGENT],
  ['apps/web/src/routes/machine-authorize-page.tsx', ['machine-']],
  ['apps/web/src/components/model-select-core.tsx', AGENT],
  [
    'apps/web/src/components/filter-picker.tsx',
    [
      'picker-filter',
      'settings-routing',
      'first-run-setup',
      'project-settings-base-branch',
      'schedules-',
      'chief-home-tasks-panel',
    ],
  ],
  [
    'apps/web/src/components/profile-card.tsx',
    ['avatar-', 'user-menu-', 'paper-', 'account-', ...AGENT],
  ],
  [
    'apps/web/src/components/settings-list.tsx',
    ['paper-', 'account-', 'cds-settings', 'user-menu-', ...AGENT, ...PAGES],
  ],
  [
    'apps/web/src/components/empty-state.tsx',
    ['paper-', 'dead-buttons', 'title-band-clicks', 'user-menu-', ...RESOURCES, ...PAGES],
  ],
  ['apps/web/src/components/form-layout.tsx', ['paper-', 'account-', ...AGENT, ...PAGES]],
  [
    'apps/web/src/components/brand-marks.tsx',
    ['machines-', 'title-', 'brand-', 'usage-popover-icons'],
  ],
  [
    'apps/web/src/components/model-identity.tsx',
    ['usage-popover-icons', 'settings-routing', 'usage-page'],
  ],
  ['apps/web/src/components/use-dismiss-on-overlay.ts', ['usage-popover-icons']],
  [
    'apps/web/src/components/queued-capsules.tsx',
    ['detail-composer-queue-stop', 'chief-home-busy'],
  ],
  ['apps/web/vitest.config.ts', []],
  [
    'apps/web/DESIGN.md',
    ['texture-', 'a11y-axe', 'design-rules-', 'no-layout-shift', 'web-vitals-perf'],
  ],
  ['apps/web/src/components/ui/INVENTORY.md', []],
  ['apps/web/src/detail/workspace-file-link.tsx', ['message-file-open', 'media-lightbox']],
  ['apps/web/src/detail/chat-markdown.tsx', ['message-file-open', 'media-lightbox']],
  ['apps/web/src/detail/artifact-attachment.tsx', [...DETAIL, 'chief-files', 'media-lightbox']],
  ['apps/web/src/api/workspace-file.ts', ['message-file-open', 'media-lightbox']],
  [
    'apps/web/src/board/file-pane.ts',
    [...BOARD, 'chief-files', 'message-file-open', 'media-lightbox', 'attachment-strip'],
  ],
  [
    'apps/web/src/board/file-data.ts',
    [...BOARD, 'chief-files', 'message-file-open', 'media-lightbox', 'artifact-'],
  ],
  ['apps/web/e2e/chief-home-mock.ts', ['chief-home-', 'message-file-open']],
  ['apps/web/e2e/demo-server.ts', ['demo-mode']],
  ['apps/web/src/api/sse.ts', ['multi-tab-streams']],
  ['apps/web/src/api/sse-connection.ts', ['multi-tab-streams']],
  ['apps/web/src/api/stream-target.ts', ['multi-tab-streams']],
  ['apps/server/src/services/team-stream-socket.ts', ['multi-tab-streams']],
  ['apps/server/src/services/team-stream-session.ts', ['multi-tab-streams']],
  ['apps/web/e2e/live-server.ts', LIVE_SERVER],
  ['apps/web/e2e/live-server-tether.mjs', LIVE_SERVER],
  ['apps/web/e2e/live-server-spawner.ts', LIVE_SERVER],
]);

export const DIR_RULES = [
  { prefix: 'apps/web/src/usage/', specs: ['usage-page'] },
  { prefix: 'apps/web/src/runs/', specs: ['run-trace'] },
  { prefix: 'apps/web/src/search/', specs: ['search-'] },
  {
    prefix: 'apps/web/src/board/artifact/',
    specs: [
      'artifact-',
      'design-view',
      'card-corner-clipping',
      'chief-files',
      'message-file-open',
      'media-lightbox',
      'attachment-strip',
    ],
  },
  { prefix: 'apps/web/src/board/design/', specs: ['design-view'] },
  { prefix: 'apps/web/src/board/', specs: BOARD },
  {
    prefix: 'apps/web/src/task-panel/',
    specs: [...BOARD, ...CHIEF, ...PAGES, ...RESOURCES, ...AGENT],
  },
  { prefix: 'apps/web/src/chief/', specs: CHIEF },
  { prefix: 'apps/web/src/detail/', specs: DETAIL },
  { prefix: 'apps/web/src/overlay/', specs: OVERLAY },
  { prefix: 'apps/web/src/pages/', specs: PAGES },
  { prefix: 'apps/web/src/resources/', specs: RESOURCES },
  { prefix: 'apps/web/src/settings/', specs: [...RESOURCES, ...SIDEBAR] },
  { prefix: 'apps/web/src/secondary/', specs: SECONDARY },
  { prefix: 'apps/web/src/pwa/', specs: ['notify-', 'push-device-switch'] },
  { prefix: 'apps/web/src/components/texture/', specs: ['texture-'] },
  {
    prefix: 'apps/web/design/surfaces/',
    specs: ['design-rules-', 'no-layout-shift', 'web-vitals-perf'],
  },
  { prefix: 'apps/web/src/design/', specs: ['texture-'] },
  { prefix: 'apps/web/test/', specs: [] },
];

const FULL_PATH_PREFIXES = [
  'apps/web/src/ui/',
  'apps/web/src/styles/',
  'apps/web/src/i18n/',
  'apps/web/src/api/',
  'apps/web/src/fixtures/',
  'apps/web/src/icons/',
  'apps/web/src/App.tsx',
  'apps/web/src/main.tsx',
  'apps/web/src/theme.ts',
  'apps/web/src/phase.ts',
  'apps/web/index.html',
  'apps/web/vite.config.ts',
  'apps/web/playwright.config.ts',
  'apps/web/package.json',
  'apps/web/tsconfig',
  'apps/web/e2e/evidence.ts',
  'apps/web/e2e/png.ts',
  'scripts/diff-base.mjs',
  'scripts/e2e-affected.mjs',
  'scripts/e2e-affected-rules.mjs',
  'scripts/e2e-affected-select.mjs',
  'scripts/e2e-affected-shards.mjs',
  'scripts/heavy-slots.mjs',
  'scripts/test-admission.mjs',
  'scripts/owned-process.mjs',
  'scripts/timed-partition.mjs',
];

const e2eSourcesByRoot = new Map();

function readOptional(file) {
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

function importingSpecs(path, repoRoot) {
  const webDir = join(repoRoot, 'apps/web');
  const e2eDir = join(webDir, 'e2e');
  let e2eSources = e2eSourcesByRoot.get(repoRoot);
  if (!e2eSources) {
    e2eSources = {
      texts: existsSync(e2eDir)
        ? new Map(
            readdirSync(e2eDir, { recursive: true, withFileTypes: true })
              .filter((entry) => entry.isFile() && /\.(?:[cm]?js|tsx?)$/.test(entry.name))
              .map((entry) => {
                const file = join(entry.parentPath, entry.name);
                return [relative(e2eDir, file), readFileSync(file, 'utf8')];
              }),
          )
        : new Map(),
      config: ['playwright.config.ts', 'package.json']
        .map((file) => readOptional(join(webDir, file)))
        .join('\n'),
    };
    e2eSourcesByRoot.set(repoRoot, e2eSources);
  }
  const { texts, config } = e2eSources;
  const count = (text, re) => text.match(re)?.length ?? 0;
  const specs = new Set();
  const seen = new Set([path.slice(E2E_PREFIX.length)]);
  const queue = [...seen];
  while (queue.length > 0) {
    const file = queue.shift();
    if (!/^[^/]+\.(?:ts|mjs|js)$/.test(file))
      return { specs: [], why: `${file} is not a top-level e2e module` };
    if (FULL_PATH_PREFIXES.some((prefix) => (E2E_PREFIX + file).startsWith(prefix)))
      return { specs: [], why: `reaches ${file}` };
    for (const mapped of FILE_RULES.get(E2E_PREFIX + file) ?? []) specs.add(mapped);
    const stem = file.replace(/\.[^.]+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const mention = new RegExp(`["'\`/}]${stem}(\\.[A-Za-z0-9]+)?([?#][^"'\`]*)?["'\`]`, 'gi');
    const imported = new RegExp(
      `(?:from|import)\\s*\\(?\\s*["']\\./${stem}(\\.(?:js|ts|mjs))?["']`,
      'gi',
    );
    if (count(config, mention) > 0)
      return { specs: [], why: `the playwright config or package.json names ${file}` };
    for (const [other, text] of texts) {
      if (other === file) continue;
      const mentions = count(text, mention);
      if (mentions === 0) continue;
      if (count(text, imported) < mentions)
        return { specs: [], why: `${other} names ${file} outside an import` };
      if (seen.has(other)) continue;
      seen.add(other);
      if (other.endsWith('.spec.ts')) specs.add(other);
      queue.push(other);
    }
  }
  const n = specs.size;
  return n > 0
    ? { specs: [...specs].sort(), why: `imported by ${n} spec${n === 1 ? '' : 's'}` }
    : { specs: [], why: 'no spec imports it' };
}

function classify(path, dependencies, workspace, i18n, repoRoot) {
  if (path.startsWith(E2E_PREFIX) && path.endsWith('.spec.ts')) {
    return { specs: [path.slice(E2E_PREFIX.length)], why: 'the spec itself' };
  }
  if (DEPENDENCY_FILES.includes(path)) return dependencies();
  if (path === I18N_EN_PATH) return i18n();
  const snapshotOwner = path.match(SNAPSHOT_DIR)?.[1];
  if (snapshotOwner != null) return { specs: [snapshotOwner], why: 'a baseline of that spec' };
  const fileRule = FILE_RULES.get(path);
  if (fileRule != null) return { specs: fileRule, why: 'file map' };
  const dirHits = DIR_RULES.filter((r) => path.startsWith(r.prefix));
  if (dirHits.length > 0) {
    const longest = dirHits.reduce((a, b) => (b.prefix.length > a.prefix.length ? b : a));
    return { specs: longest.specs, why: `area ${longest.prefix}` };
  }
  if (FULL_PATH_PREFIXES.some((p) => path === p || path.startsWith(p))) {
    return { specs: null, why: 'shared surface' };
  }
  if (path.startsWith(E2E_PREFIX)) {
    const { specs, why } = importingSpecs(path, repoRoot);
    return { specs: specs.length > 0 ? specs : null, why };
  }
  if (path.startsWith('apps/web/')) return { specs: null, why: 'unmapped web path' };
  if (path.startsWith('apps/server/')) {
    return {
      specs: LIVE_SERVER,
      why: 'server surface (these specs spawn a real server; the stack layer is the real coverage)',
    };
  }
  if (path.startsWith('packages/shared/src/node/')) {
    return { specs: [], why: 'node-only shared module (not imported by web)' };
  }
  return workspace()(path) ?? { specs: [], why: 'outside the web e2e surface' };
}

export function listSpecs(repoRoot = DEFAULT_REPO_ROOT) {
  const e2eDir = join(repoRoot, E2E_PREFIX);
  if (!existsSync(e2eDir)) return [];
  return readdirSync(e2eDir).filter((f) => f.endsWith('.spec.ts'));
}

function expand(prefixes, allSpecs, warn = console.warn) {
  const matched = new Set();
  for (const prefix of prefixes) {
    const hits = allSpecs.filter((f) => f.startsWith(prefix));
    if (hits.length === 0) {
      warn(
        `[e2e:affected] WARNING: spec prefix "${prefix}" matches nothing — the area map has rotted, fix scripts/e2e-affected.mjs`,
      );
    }
    for (const h of hits) matched.add(h);
  }
  return [...matched].sort();
}

export function isTestOnly(path) {
  return (
    /\.test\.[cm]?[jt]sx?$/.test(path) ||
    path.includes('/__snapshots__/') ||
    /^(apps|packages)\/[^/]+\/test\//.test(path)
  );
}

export function selectSpecs({
  paths,
  allSpecs,
  dependencies,
  workspace,
  i18n,
  repoRoot = DEFAULT_REPO_ROOT,
  warn = console.warn,
}) {
  const productPaths = paths.filter((path) => !isTestOnly(path));
  let impact = null;
  const dependencyImpact = () => {
    impact ??= dependencies();
    return impact;
  };
  let reach = null;
  const workspaceReach = () => {
    reach ??= workspace();
    return reach;
  };
  let enImpact = null;
  const i18nCheck = () => {
    enImpact ??= i18n
      ? i18n()
      : {
          specs: null,
          why: 'cannot compare i18n/en.ts',
        };
    return enImpact;
  };
  let full = false;
  const picked = new Set();
  const reasons = [];
  for (const path of productPaths) {
    const { specs, why } = classify(path, dependencyImpact, workspaceReach, i18nCheck, repoRoot);
    const axe = specs !== null && path.startsWith('apps/web/src/') && !path.endsWith('.md');
    reasons.push(
      `  ${path} → ${specs === null ? `FULL (${why})` : specs.length === 0 && !axe ? `none (${why})` : why}${axe ? ' + a11y-axe' : ''}`,
    );
    if (specs === null) full = true;
    for (const s of specs ?? []) picked.add(s);
    if (axe) picked.add('a11y-axe');
  }
  if (full) return { full, selection: [...allSpecs].sort(), reasons };
  const selection = expand([...picked], allSpecs, warn);
  return { full, selection, reasons };
}

export function narrowPreflightFallbackSelection({
  full,
  selection,
  paths,
  allSpecs,
  fallbackCore,
  warn = console.warn,
}) {
  if (!fallbackCore || allSpecs.length === 0) {
    return { selection, full, mode: null };
  }
  if (selection.length === 0) {
    const coreSpec = allSpecs.includes('board-shell.spec.ts') ? 'board-shell.spec.ts' : allSpecs[0];
    return { selection: [coreSpec], full: false, mode: 'empty-fallback' };
  }
  const touchesWebProduct = paths.some((path) => !isTestOnly(path) && path.startsWith('apps/web/'));
  if (full && !touchesWebProduct) {
    const narrowed = expand([...LIVE_SERVER, 'board-shell.spec.ts'], allSpecs, warn);
    if (narrowed.length > 0) {
      return { selection: narrowed, full: false, mode: 'non-web-shared-fallback' };
    }
  }
  return { selection, full, mode: null };
}
