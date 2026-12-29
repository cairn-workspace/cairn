import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

test('apps/nsh/src/lib/machine-handoff.ts delegates terminal phase checks to packages/shared/src/protocol/phase', () => {
  const src = readFileSync(join(ROOT, 'apps/nsh/src/lib/machine-handoff.ts'), 'utf8');
  assert.ok(
    src.includes('packages/shared/src/protocol/phase'),
    'expected machine-handoff.ts to import terminal phase helper from packages/shared/src/protocol/phase',
  );
});

test('apps/nsh/src/lib/worktrees.ts delegates branchPrefixProblem validation to packages/shared/src/tools/git-settings', () => {
  const src = readFileSync(join(ROOT, 'apps/nsh/src/lib/worktrees.ts'), 'utf8');
  assert.ok(
    src.includes('packages/shared/src/tools/git-settings'),
    'expected worktrees.ts to import branchPrefixProblem from packages/shared/src/tools/git-settings',
  );
});

test('apps/nsh/src/lib/mcp-directory.ts imports FLAGSHIP_APP_ORDER and INLINE_DIRECTORY_CATEGORIES from packages/shared', () => {
  const src = readFileSync(join(ROOT, 'apps/nsh/src/lib/mcp-directory.ts'), 'utf8');
  assert.ok(
    src.includes('packages/shared/src/tools/connector-directory'),
    'expected mcp-directory.ts to import directory constants from packages/shared/src/tools/connector-directory',
  );
  assert.equal(
    /const FLAGSHIP_ORDER\s*=/.test(src),
    false,
    'expected mcp-directory.ts not to hand-mirror FLAGSHIP_ORDER',
  );
});

test('apps/nsh/src/api/types.ts imports PendingMachineEnrollment, ComputerRecord, and MachineAccountEntry from packages/shared', () => {
  const src = readFileSync(join(ROOT, 'apps/nsh/src/api/types.ts'), 'utf8');
  assert.ok(src.includes('packages/shared/src/protocol/machine-wire'));
  assert.ok(src.includes('packages/shared/src/protocol/computer'));
  assert.ok(src.includes('MachineAccountEntry'));
  assert.equal(/^export interface PendingMachineEnrollment\b/m.test(src), false);
});

test('scripts/ops/quality/hygiene-ratchet.mjs includes apps/nsh/src and does not skip components/', () => {
  const src = readFileSync(join(ROOT, 'scripts/ops/quality/hygiene-ratchet.mjs'), 'utf8');
  assert.ok(src.includes("'apps/nsh/src'"), 'expected SCAN_ROOTS to include apps/nsh/src');
  assert.equal(
    src.includes("'components'"),
    false,
    'expected walkSourceFiles not to skip components/ directories',
  );
});

const EDITING_KEYS = ['mod+v', 'mod+c', 'mod+x', 'mod+a', 'mod+z', 'mod+shift+z'];

function listNshSourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.nsh') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listNshSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

test('apps/nsh never binds standard editing shortcuts with when: "always"', () => {
  const appDir = join(ROOT, 'apps/nsh');
  const files = [join(appDir, 'App.tsx'), ...listNshSourceFiles(join(appDir, 'src'))];
  const violations = [];
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    for (const key of EDITING_KEYS) {
      const escaped = key.replace('+', '\\+');
      const re = new RegExp(`keymap\\.bind\\([^;]*["']${escaped}["'][^;]*when:\\s*["']always["']`);
      if (re.test(src)) violations.push(`${file.slice(ROOT.length + 1)}: ${key}`);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Standard editing shortcuts must not use when: "always": ${violations.join(', ')}`,
  );
  const appSrc = readFileSync(join(appDir, 'App.tsx'), 'utf8');
  assert.match(
    appSrc,
    /keymap\.bind\(\s*\{\s*"mod\+v"[\s\S]*?\}\s*,\s*\{\s*when:\s*"notEditing"\s*\}\s*\)/,
  );
});

test('apps/nsh/src/lib/window-shortcuts.ts reads ClipboardImage.url for unfocused image paste', () => {
  const src = readFileSync(join(ROOT, 'apps/nsh/src/lib/window-shortcuts.ts'), 'utf8');
  assert.match(src, /img\.url\s*\?\?\s*img\.uri/);
});

const LEGACY_ASYNC_COMPONENTS_WITHOUT_3STATE = new Set([
  'AnnotatedPage.tsx',
  'CodeCard.tsx',
  'CodeSource.tsx',
  'ComputerLive.tsx',
  'ConversationComposer.tsx',
  'ConversationPane.tsx',
  'CreateProjectCard.tsx',
  'FavoriteModelsGroup.tsx',
  'FavoriteStar.tsx',
  'GitSection.tsx',
  'GithubRepoField.tsx',
  'LimitResetRow.tsx',
  'MessageAttachments.tsx',
  'MobileLiveTab.tsx',
  'OnboardingFlow.tsx',
  'OwnBrowserSetupCard.tsx',
  'ProjectBaseBranchPicker.tsx',
  'ProjectGitSettings.tsx',
  'RememberedStepRow.tsx',
  'RightPanel.tsx',
  'SecretCard.tsx',
  'SettingsWindow.tsx',
  'SideChatTab.tsx',
  'SignInForm.tsx',
  'TakeoverCard.tsx',
  'TaskApp.tsx',
  'TaskThreadTab.tsx',
  'UpdatedNotice.tsx',
  'UsageSection.tsx',
  'VoiceSection.tsx',
  'WorkTrace.tsx',
  'Worktrees.tsx',
]);

test('new fallible async components in apps/nsh/src/features enforce the 3-state UI contract', () => {
  const dir = join(ROOT, 'apps/nsh/src/features');
  const entries = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() && entry.name.endsWith('.tsx') && !entry.name.endsWith('.mobile.tsx'),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
  const violations = [];
  const staleAllowlist = [];
  for (const entry of entries) {
    const name = entry.name;
    const content = readFileSync(join(entry.parentPath, entry.name), 'utf8');
    const hasAsync = /\basync\s*\(|\basync\s+function\b|\bawait\s+/.test(content);
    const has3State = /\b(?:useFallibleAction|InlineActionFeedback|InlineError|FormSheet)\b/.test(
      content,
    );
    if (hasAsync && !has3State) {
      if (!LEGACY_ASYNC_COMPONENTS_WITHOUT_3STATE.has(name)) {
        violations.push(name);
      }
    } else if (LEGACY_ASYNC_COMPONENTS_WITHOUT_3STATE.has(name)) {
      staleAllowlist.push(name);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Async components must use useFallibleAction + InlineActionFeedback/InlineError (or FormSheet): ${violations.join(', ')}`,
  );
  assert.deepEqual(
    staleAllowlist,
    [],
    `Remove migrated or non-async components from LEGACY_ASYNC_COMPONENTS_WITHOUT_3STATE: ${staleAllowlist.join(', ')}`,
  );
});

test('FormSheet ListUnderActions uses topFootMask and scrollbarInset without fadeEdges or flat hairline borders', () => {
  const src = readFileSync(join(ROOT, 'apps/nsh/src/ui/settings-parts.tsx'), 'utf8');
  const blockMatch = src.match(/function ListUnderActions\([\s\S]*?\n\}/);
  assert.ok(blockMatch, 'ListUnderActions definition must exist in settings-parts.tsx');
  const block = blockMatch[0];
  assert.match(
    block,
    /topFootMask\(/,
    'ListUnderActions must apply topFootMask for 3-stop translucent top/bottom edge fading',
  );
  assert.match(
    block,
    /scrollbarInset=\{\{\s*top:\s*HEADER_HEIGHT,\s*bottom:\s*ACTIONS_HEIGHT\s*\}\}/,
    'ListUnderActions must set scrollbarInset={{ top: HEADER_HEIGHT, bottom: ACTIONS_HEIGHT }}',
  );
  assert.doesNotMatch(
    block,
    /\bfadeEdges\b/,
    'ListUnderActions must not use 2-stop AppScroll fadeEdges',
  );
  assert.doesNotMatch(
    block,
    /border-t-\[0\.5px\]\s+border-b-\[0\.5px\]\s+border-hairline/,
    'ListUnderActions must not frame AppScroll with flat top/bottom hairline borders',
  );
  assert.doesNotMatch(
    src,
    /\bfootMask\b/,
    'settings-parts.tsx must not retain an unused footMask import',
  );
});
