import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import '../ops/verify/macmini-nsh-verify.test.mjs';
import {
  detectVisualDiffFiles,
  evaluateFallibleLayoutStability,
  evaluateVideoQuality,
  evaluateVisualEvidence,
  findEvidenceUrls,
  findNewSurfaceReason,
  findNoVisualChangeReason,
  findStaticUiOnlyReason,
  findVideoUrls,
  hasPairedBeforeAfterEvidence,
  hasVerificationMarker,
  hasVideoVerificationMarker,
  isInteractiveNshUiPath,
  isNonInteractivePrTitle,
  isNshUiPath,
  parseCommentsContent,
  runNshVisualEvidenceGate,
} from './nsh-visual-evidence-gate.mjs';

const GATE_SCRIPT = resolve(import.meta.dirname, 'nsh-visual-evidence-gate.mjs');

function initRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-nsh-visual-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (args) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim();
  git(['init', '-b', 'main']);
  writeFileSync(join(dir, 'README.md'), 'init\n');
  git(['add', 'README.md']);
  git(['commit', '-m', 'chore: init']);
  const baseSha = git(['rev-parse', 'HEAD']);
  return { dir, git, baseSha };
}

test('isNshUiPath and isInteractiveNshUiPath distinguish interactive UI paths from store/hooks and tests', () => {
  assert.equal(isNshUiPath('apps/nsh/src/components/UpdatedNotice.tsx'), true);
  assert.equal(isNshUiPath('apps/nsh/src/ui/primitives.tsx'), true);
  assert.equal(isNshUiPath('apps/nsh/src/mobile/Home.tsx'), true);
  assert.equal(isNshUiPath('apps/nsh/src/store/app-store.ts'), true);
  assert.equal(isNshUiPath('apps/nsh/src/hooks/use-theme.ts'), true);
  assert.equal(isNshUiPath('apps/nsh/src/App.tsx'), true);
  assert.equal(isNshUiPath('apps/nsh/App.tsx'), true);

  assert.equal(isInteractiveNshUiPath('apps/nsh/src/components/UpdatedNotice.tsx'), true);
  assert.equal(isInteractiveNshUiPath('apps/nsh/src/ui/primitives.tsx'), true);
  assert.equal(isInteractiveNshUiPath('apps/nsh/src/mobile/Home.tsx'), true);
  assert.equal(isInteractiveNshUiPath('apps/nsh/src/App.tsx'), true);
  assert.equal(isInteractiveNshUiPath('apps/nsh/App.tsx'), true);
  assert.equal(isInteractiveNshUiPath('apps/nsh/src/store/app-store.ts'), false);
  assert.equal(isInteractiveNshUiPath('apps/nsh/src/hooks/use-theme.ts'), false);
  assert.equal(isInteractiveNshUiPath('apps/nsh/src/components/UpdatedNotice.test.tsx'), false);

  assert.equal(isNshUiPath('apps/nsh/src/components/UpdatedNotice.test.tsx'), false);
  assert.equal(isNshUiPath('apps/nsh/src/ui/button.spec.ts'), false);
  assert.equal(isNshUiPath('apps/nsh/src/store/app-store.test.ts'), false);
  assert.equal(isNshUiPath('apps/nsh/src/hooks/use-theme.spec.ts'), false);
  assert.equal(isNshUiPath('apps/nsh/src/api/types.ts'), true);
  assert.equal(isInteractiveNshUiPath('apps/nsh/src/api/types.ts'), false);
  assert.equal(isNshUiPath('apps/nsh/src/components/__tests__/Banner.tsx'), false);
  assert.equal(isNshUiPath('scripts/gates/nsh-visual-evidence-gate.mjs'), false);
  assert.equal(isNshUiPath('apps/server/src/index.ts'), false);
});

test('isNonInteractivePrTitle matches chore, docs, refactor, and test prefixes only', () => {
  assert.equal(isNonInteractivePrTitle('arch(nsh,shared): deduplicate DTOs'), true);
  assert.equal(isNonInteractivePrTitle('chore(nsh): clean up styles'), true);
  assert.equal(isNonInteractivePrTitle('docs: update screenshots'), true);
  assert.equal(isNonInteractivePrTitle('refactor(ui)!: extract helper'), true);
  assert.equal(isNonInteractivePrTitle('test(nsh): add coverage'), true);
  assert.equal(isNonInteractivePrTitle('feat(nsh): add drawer'), false);
  assert.equal(isNonInteractivePrTitle('fix(nsh): repair toggle'), false);
  assert.equal(isNonInteractivePrTitle('perf(nsh): reduce re-renders'), false);
  assert.equal(isNonInteractivePrTitle(''), false);
});

test('findEvidenceUrls and findVideoUrls recognize screenshots, video extensions, and video tags', () => {
  assert.deepEqual(
    findEvidenceUrls([
      '![after](https://raw.githubusercontent.com/xiechimon/cairn-evidence/main/qa/pr-1.png)',
    ]),
    ['https://raw.githubusercontent.com/xiechimon/cairn-evidence/main/qa/pr-1.png'],
  );
  assert.deepEqual(
    findEvidenceUrls(['<img src="https://github.com/user-attachments/assets/abc-123" />']),
    ['https://github.com/user-attachments/assets/abc-123'],
  );
  assert.deepEqual(findEvidenceUrls(['<video src="https://example.com/demo.mp4?raw=1"></video>']), [
    'https://example.com/demo.mp4?raw=1',
  ]);
  assert.deepEqual(
    findEvidenceUrls(['See https://example.com/clip.webm and https://example.com/shot.webp']),
    ['https://example.com/clip.webm', 'https://example.com/shot.webp'],
  );
  assert.deepEqual(findEvidenceUrls(['No link, just cairn-evidence and shot.png text']), []);
  assert.deepEqual(findEvidenceUrls(['https://example.com/report.html']), []);

  assert.deepEqual(
    findVideoUrls(['https://raw.githubusercontent.com/xiechimon/cairn-evidence/main/qa/demo.mp4']),
    ['https://raw.githubusercontent.com/xiechimon/cairn-evidence/main/qa/demo.mp4'],
  );
  assert.deepEqual(
    findVideoUrls(['See https://example.com/clip.webm and https://example.com/capture.mov?dl=1']),
    ['https://example.com/clip.webm', 'https://example.com/capture.mov?dl=1'],
  );
  assert.deepEqual(
    findVideoUrls([
      '<video src="https://github.com/user-attachments/assets/vid-456" controls></video>',
    ]),
    ['https://github.com/user-attachments/assets/vid-456'],
  );
  assert.deepEqual(
    findVideoUrls([
      '![after](https://raw.githubusercontent.com/xiechimon/cairn-evidence/main/qa/pr-7744.png)',
      'https://github.com/user-attachments/assets/static-img-123',
    ]),
    [],
  );
});

test('marker and exemption helpers validate markers strictly', () => {
  assert.equal(hasVerificationMarker(['[nsh-screenshot-verified]']), true);
  assert.equal(hasVerificationMarker(['[video-self-verified]']), true);
  assert.equal(hasVerificationMarker(['looks good to me']), false);
  assert.equal(hasVideoVerificationMarker(['[video-self-verified]']), true);
  assert.equal(hasVideoVerificationMarker(['[nsh-screenshot-verified]']), false);
  assert.equal(
    findNoVisualChangeReason(['[no-visual-change: rename internal prop]']),
    'rename internal prop',
  );
  assert.equal(findNoVisualChangeReason(['[no-visual-change: ]']), null);
  assert.equal(findNoVisualChangeReason(['[no-visual-change:]']), null);
  assert.equal(
    findStaticUiOnlyReason(['[static-ui-only: update button label copy]']),
    'update button label copy',
  );
  assert.equal(findStaticUiOnlyReason(['[static-ui-only: ]']), null);
  assert.equal(findStaticUiOnlyReason(['[static-ui-only:]']), null);
});

test('parseCommentsContent parses GitHub JSON comment arrays and plain text', () => {
  assert.deepEqual(parseCommentsContent(JSON.stringify([{ body: 'first' }, { body: 'second' }])), [
    'first',
    'second',
  ]);
  assert.deepEqual(parseCommentsContent('plain text comment'), ['plain text comment']);
  assert.deepEqual(parseCommentsContent('   '), []);
});

test('evaluateVisualEvidence enforces video + [video-self-verified] for interactive UI PRs (#7744 negative control)', () => {
  const uiFiles = ['apps/nsh/src/components/UpdatedNotice.tsx'];
  assert.equal(
    evaluateVisualEvidence({ changedFiles: uiFiles, eventName: 'merge_group' }).ok,
    true,
  );
  assert.equal(evaluateVisualEvidence({ changedFiles: uiFiles, isDraft: true }).ok, true);
  assert.equal(evaluateVisualEvidence({ changedFiles: ['scripts/foo.mjs'] }).ok, true);

  const pr7744PngOnly = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prTitle: 'feat(nsh): update notice action button',
    prBody:
      '![after](https://raw.githubusercontent.com/xiechimon/cairn-evidence/main/qa/pr-7744.png)\n[nsh-screenshot-verified]',
  });
  assert.equal(pr7744PngOnly.ok, false);
  assert.match(pr7744PngOnly.reason, /real runtime video URL/i);
  assert.match(pr7744PngOnly.reason, /\[video-self-verified\]/);
  assert.match(pr7744PngOnly.reason, /docs\/ops\/verification-3-layer\.md/);
  assert.match(pr7744PngOnly.reason, /AGENTS\.md/);

  const videoWithoutMarker = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prTitle: 'fix(nsh): fix toggle state',
    prBody:
      'https://raw.githubusercontent.com/xiechimon/cairn-evidence/main/qa/pr-7744.mp4\n[nsh-screenshot-verified]',
  });
  assert.equal(videoWithoutMarker.ok, false);
  assert.match(videoWithoutMarker.reason, /\[video-self-verified\]/);

  const markerWithoutVideo = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prTitle: 'feat(nsh): add sheet',
    prBody:
      '![after](https://raw.githubusercontent.com/xiechimon/cairn-evidence/main/qa/pr-7744.png)\n[video-self-verified]',
  });
  assert.equal(markerWithoutVideo.ok, false);
  assert.match(markerWithoutVideo.reason, /real runtime video URL/i);

  const passWithMp4 = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prTitle: 'feat(nsh): update notice action button',
    prBody:
      'https://raw.githubusercontent.com/xiechimon/cairn-evidence/main/qa/compare-before-after.mp4',
    prComments: ['Verified interaction [video-self-verified]'],
  });
  assert.equal(passWithMp4.ok, true);

  const passWithWebm = evaluateVisualEvidence({
    changedFiles: ['apps/nsh/App.tsx'],
    prTitle: 'fix(nsh): navigation transition',
    prBody:
      'Before: https://example.test/before.webm\nAfter: https://example.test/after.webm\n[video-self-verified]',
  });
  assert.equal(passWithWebm.ok, true);

  const passWithVideoTag = evaluateVisualEvidence({
    changedFiles: ['apps/nsh/src/mobile/Home.tsx'],
    prTitle: 'feat(nsh): mobile swipe action',
    prBody:
      '<video src="https://github.com/user-attachments/assets/abc-123"></video>\n[new-surface: brand new mobile swipe drawer]',
    prComments: ['[video-self-verified]'],
  });
  assert.equal(passWithVideoTag.ok, true);

  const passStaticUiOnly = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prTitle: 'feat(nsh): tweak copy token',
    prBody:
      '![compare](https://example.test/compare-copy-token.png)\n[nsh-screenshot-verified]\n[static-ui-only: pure copy and color token update]',
  });
  assert.equal(passStaticUiOnly.ok, true);

  const failStaticUiOnlyWithoutScreenshot = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prTitle: 'feat(nsh): tweak copy token',
    prBody: '[static-ui-only: pure copy and color token update]',
  });
  assert.equal(failStaticUiOnlyWithoutScreenshot.ok, false);
  assert.match(failStaticUiOnlyWithoutScreenshot.reason, /visual evidence URL/);

  const passChoreWithPng = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prTitle: 'chore(nsh): cleanup component layout',
    prBody:
      '![before](https://example.test/before.png)\n![after](https://example.test/after.png)\n[nsh-screenshot-verified]',
  });
  assert.equal(passChoreWithPng.ok, true);

  const passStoreHookWithPng = evaluateVisualEvidence({
    changedFiles: ['apps/nsh/src/store/app-store.ts'],
    prTitle: 'feat(nsh): update store slice',
    prBody: '![compare](https://example.test/compare-store.png)\n[nsh-screenshot-verified]',
  });
  assert.equal(passStoreHookWithPng.ok, true);

  const passOptOut = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prTitle: 'feat(nsh): extract internal helper',
    prBody: '[no-visual-change: pure helper extraction with identical rendered output]',
  });
  assert.equal(passOptOut.ok, true);
});

test('CLI enforces video evidence for interactive UI diffs and prints doc pointers and remediation commands', (t) => {
  const { dir, git, baseSha } = initRepo(t);
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  writeFileSync(join(dir, 'scripts/tool.mjs'), 'export const ok = true;\n');
  git(['add', 'scripts/tool.mjs']);
  git(['commit', '-m', 'chore: add tool']);

  const nonUiRun = spawnSync(
    process.execPath,
    [GATE_SCRIPT, '--root', dir, '--base', baseSha, '--event', 'pull_request'],
    { encoding: 'utf8' },
  );
  assert.equal(nonUiRun.status, 0, nonUiRun.stderr);
  assert.match(nonUiRun.stdout, /PASS \(no apps\/nsh UI files changed/);

  mkdirSync(join(dir, 'apps/nsh/src/components'), { recursive: true });
  writeFileSync(
    join(dir, 'apps/nsh/src/components/Banner.tsx'),
    'export const Banner = () => <View><Text>Banner</Text></View>;\n',
  );
  git(['add', 'apps/nsh/src/components/Banner.tsx']);
  git(['commit', '-m', 'feat(nsh): add banner']);

  const bodyFile = join(dir, 'pr-body.md');
  const commentsFile = join(dir, 'pr-comments.json');
  writeFileSync(
    bodyFile,
    'Screenshot: https://raw.githubusercontent.com/xiechimon/cairn-evidence/main/qa/banner.png\n',
  );
  writeFileSync(commentsFile, JSON.stringify([{ body: '[nsh-screenshot-verified]' }]));

  const pngOnlyFailRun = spawnSync(
    process.execPath,
    [
      GATE_SCRIPT,
      '--root',
      dir,
      '--base',
      baseSha,
      '--event',
      'pull_request',
      '--pr-title',
      'feat(nsh): add interactive banner',
      '--pr-body-file',
      bodyFile,
      '--pr-comments-file',
      commentsFile,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(pngOnlyFailRun.status, 1);
  assert.match(pngOnlyFailRun.stderr, /docs\/ops\/verification-3-layer\.md/);
  assert.match(pngOnlyFailRun.stderr, /AGENTS\.md/);
  assert.match(pngOnlyFailRun.stderr, /scripts\/ops\/verify\/macmini-nsh-verify\.mjs/);
  assert.match(pngOnlyFailRun.stderr, /macmini-nsh-record\.sh/);
  assert.match(pngOnlyFailRun.stderr, /ios-nsh-record\.sh/);

  writeFileSync(
    bodyFile,
    'Video: https://raw.githubusercontent.com/xiechimon/cairn-evidence/main/qa/compare-before-after.mp4\n',
  );
  writeFileSync(commentsFile, JSON.stringify([{ body: '[video-self-verified]' }]));

  const passRun = spawnSync(
    process.execPath,
    [
      GATE_SCRIPT,
      '--root',
      dir,
      '--base',
      baseSha,
      '--event',
      'pull_request',
      '--pr-title',
      'feat(nsh): add interactive banner',
      '--pr-body-file',
      bodyFile,
      '--pr-comments-file',
      commentsFile,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(passRun.status, 0, passRun.stderr);
  assert.match(passRun.stdout, /PASS \(/);

  const mergeGroupRun = spawnSync(
    process.execPath,
    [GATE_SCRIPT, '--root', dir, '--base', baseSha, '--event', 'merge_group'],
    { encoding: 'utf8' },
  );
  assert.equal(mergeGroupRun.status, 0, mergeGroupRun.stderr);
  assert.match(mergeGroupRun.stdout, /SKIP \(merge_group event\)/);

  const optOutFile = join(dir, 'pr-optout.md');
  writeFileSync(optOutFile, '[no-visual-change: refactor props only]\n');
  const nonVisualOptOutDir = initRepo(t);
  mkdirSync(join(nonVisualOptOutDir.dir, 'apps/nsh/src/lib'), { recursive: true });
  writeFileSync(
    join(nonVisualOptOutDir.dir, 'apps/nsh/src/lib/banner-helper.ts'),
    'export const bannerLabel = (s: string) => s.trim();\n',
  );
  nonVisualOptOutDir.git(['add', 'apps/nsh/src/lib/banner-helper.ts']);
  nonVisualOptOutDir.git(['commit', '-m', 'refactor(nsh): extract banner helper']);
  const optOutRun = spawnSync(
    process.execPath,
    [
      GATE_SCRIPT,
      '--root',
      nonVisualOptOutDir.dir,
      '--base',
      nonVisualOptOutDir.baseSha,
      '--event',
      'pull_request',
      '--pr-title',
      'refactor(nsh): extract banner helper',
      '--pr-body-file',
      optOutFile,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(optOutRun.status, 0, optOutRun.stderr);
  assert.match(optOutRun.stdout, /no-visual-change opt-out/);
});

test('runNshVisualEvidenceGate reports a failed gh api read when evidence is missing', (t) => {
  const { dir, git, baseSha } = initRepo(t);
  mkdirSync(join(dir, 'apps/nsh/src/ui'), { recursive: true });
  writeFileSync(
    join(dir, 'apps/nsh/src/ui/Badge.tsx'),
    'export const Badge = () => <View class="px-1" />;\n',
  );
  git(['add', 'apps/nsh/src/ui/Badge.tsx']);
  git(['commit', '-m', 'feat(nsh): add badge']);

  const errors = [];
  const outcome = runNshVisualEvidenceGate({
    rootDir: dir,
    baseRef: baseSha,
    eventName: 'pull_request',
    prTitle: 'feat(nsh): add badge',
    prBody: 'No evidence yet',
    repo: 'cairn-workspace/cairn',
    prNumber: '123',
    fetchTexts: () => {
      throw new Error('403 Forbidden');
    },
    log: () => {},
    error: (msg) => errors.push(msg),
  });
  assert.equal(outcome.code, 1);
  assert.equal(
    errors.some((line) => line.includes('403 Forbidden')),
    true,
  );
  assert.equal(
    errors.some((line) => line.includes('FAIL:')),
    true,
  );
});

test('a rerun reads the pull request as it is now, not as the event recorded it', (t) => {
  const { dir, git, baseSha } = initRepo(t);
  mkdirSync(join(dir, 'apps/nsh/src/ui'), { recursive: true });
  writeFileSync(
    join(dir, 'apps/nsh/src/ui/Badge.tsx'),
    'export const Badge = () => <View class="px-2" />;\n',
  );
  git(['add', 'apps/nsh/src/ui/Badge.tsx']);
  git(['commit', '-m', 'feat(nsh): add badge']);
  const withVideoEvidence = 'https://example.test/compare-before-after.mp4\n[video-self-verified]';
  const run = (eventBody, liveBody) =>
    runNshVisualEvidenceGate({
      rootDir: dir,
      baseRef: baseSha,
      eventName: 'pull_request',
      prTitle: 'feat(nsh): add badge',
      prBody: eventBody,
      repo: 'cairn-workspace/cairn',
      prNumber: '123',
      fetchTexts: () => ({ title: 'feat(nsh): add badge', body: liveBody, comments: [] }),
      log: () => {},
      error: () => {},
    }).code;
  assert.equal(run('No evidence yet', withVideoEvidence), 0);
  assert.equal(run(withVideoEvidence, 'Evidence removed'), 1);
});

test('detectVisualDiffFiles distinguishes layout/style/JSX edits from pure non-visual refactors (#8247)', () => {
  const nonVisualDiff = [
    'diff --git a/apps/nsh/src/api/oar-runtime-types.ts b/apps/nsh/src/api/oar-runtime-types.ts',
    'deleted file mode 100644',
    '--- a/apps/nsh/src/api/oar-runtime-types.ts',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-export interface OptionDetail { id: string; }',
    'diff --git a/apps/nsh/src/components/MessageAttachments.tsx b/apps/nsh/src/components/MessageAttachments.tsx',
    '--- a/apps/nsh/src/components/MessageAttachments.tsx',
    '+++ b/apps/nsh/src/components/MessageAttachments.tsx',
    '@@ -10 +10 @@',
    '-import { openOutput } from "../lib/old-outputs";',
    '+import { dispatchOpenOutput } from "../lib/outputs";',
    '@@ -80 +80 @@',
    '-  return openOutput(item);',
    '+  return dispatchOpenOutput(item);',
  ].join('\n');
  assert.deepEqual(detectVisualDiffFiles(nonVisualDiff), []);

  const layoutDiff = [
    'diff --git a/apps/nsh/src/components/Banner.tsx b/apps/nsh/src/components/Banner.tsx',
    '--- a/apps/nsh/src/components/Banner.tsx',
    '+++ b/apps/nsh/src/components/Banner.tsx',
    '@@ -12 +12 @@',
    '-  class="px-2 py-1"',
    '+  class="px-4 py-2"',
  ].join('\n');
  assert.deepEqual(detectVisualDiffFiles(layoutDiff), ['apps/nsh/src/components/Banner.tsx']);

  const tokenDiff = [
    'diff --git a/apps/nsh/src/ui/surface-tokens.ts b/apps/nsh/src/ui/surface-tokens.ts',
    '--- a/apps/nsh/src/ui/surface-tokens.ts',
    '+++ b/apps/nsh/src/ui/surface-tokens.ts',
    '@@ -5 +5 @@',
    '-export const BG = "#ffffff";',
    '+export const BG = "#fafafa";',
  ].join('\n');
  assert.deepEqual(detectVisualDiffFiles(tokenDiff), ['apps/nsh/src/ui/surface-tokens.ts']);
});

test('evaluateVisualEvidence rejects mislabeled [no-visual-change] on layout/style edits and allows pure refactors (#8247)', () => {
  const mislabeled = evaluateVisualEvidence({
    changedFiles: ['apps/nsh/src/components/Banner.tsx'],
    diffText: [
      'diff --git a/apps/nsh/src/components/Banner.tsx b/apps/nsh/src/components/Banner.tsx',
      '--- a/apps/nsh/src/components/Banner.tsx',
      '+++ b/apps/nsh/src/components/Banner.tsx',
      '@@ -4 +4 @@',
      '+  return <View style={{ padding: 12 }}><Text>Hi</Text></View>;',
    ].join('\n'),
    prTitle: 'refactor(nsh): tweak banner',
    prBody: '[no-visual-change: minor cleanup]',
  });
  assert.equal(mislabeled.ok, false);
  assert.match(mislabeled.reason, /\[no-visual-change\] rejected/);
  assert.match(mislabeled.reason, /apps\/nsh\/src\/components\/Banner\.tsx/);

  const validRefactor = evaluateVisualEvidence({
    changedFiles: ['apps/nsh/src/api/types.ts', 'apps/nsh/src/components/MessageAttachments.tsx'],
    diffText: [
      'diff --git a/apps/nsh/src/api/types.ts b/apps/nsh/src/api/types.ts',
      '--- a/apps/nsh/src/api/types.ts',
      '+++ b/apps/nsh/src/api/types.ts',
      '@@ -1 +1 @@',
      '+export type { OptionDetail } from "@cairn/shared";',
    ].join('\n'),
    prTitle: 'arch(nsh,shared): deduplicate OAR runtime DTOs',
    prBody: '[no-visual-change: dead-code removal and DTO deduplication]',
  });
  assert.equal(validRefactor.ok, true);
});

test('evaluateVideoQuality and evaluateVisualEvidence block static, zero-motion, and unrelated PR videos (#8247)', () => {
  const staticBypass = evaluateVisualEvidence({
    changedFiles: ['apps/nsh/src/components/Banner.tsx'],
    prNumber: '8247',
    prTitle: 'feat(nsh): add banner animation',
    prBody:
      'Recorded with ALLOW_STATIC_VIDEO=1: https://example.test/pr-8247/recording-8247.mp4\n[video-self-verified]',
  });
  assert.equal(staticBypass.ok, false);
  assert.match(staticBypass.reason, /ALLOW_STATIC_VIDEO=1/);

  const singleUniqueFrame = evaluateVisualEvidence({
    changedFiles: ['apps/nsh/src/components/Banner.tsx'],
    prNumber: '8247',
    prTitle: 'feat(nsh): add banner animation',
    prBody:
      'Recorded (12.0s, 1 unique frame): https://example.test/pr-8247/recording-8247.mp4\n[video-self-verified]',
  });
  assert.equal(singleUniqueFrame.ok, false);
  assert.match(singleUniqueFrame.reason, /unique frames/);

  const unrelatedPrVideo = evaluateVisualEvidence({
    changedFiles: ['apps/nsh/src/components/Banner.tsx'],
    prNumber: '9001',
    prTitle: 'feat(nsh): add banner animation',
    prBody: 'Video: https://example.test/assets/pr-8212/recording-8212.mp4\n[video-self-verified]',
  });
  assert.equal(unrelatedPrVideo.ok, false);
  assert.match(unrelatedPrVideo.reason, /unrelated PR video URL.*#8212.*#9001/);

  const probeStatic = evaluateVisualEvidence({
    changedFiles: ['apps/nsh/src/components/Banner.tsx'],
    prNumber: '8247',
    prTitle: 'feat(nsh): add banner animation',
    prBody: 'https://example.test/pr-8247/recording-8247.mp4\n[video-self-verified]',
    videoProbe: { uniqueFrames: 1, durationSec: 12.38, isStatic: true },
  });
  assert.equal(probeStatic.ok, false);
  assert.match(probeStatic.reason, /uniqueFrames=1/);

  const validVideo = evaluateVideoQuality({
    videoUrls: ['https://example.test/pr-8247/recording-8247.mp4'],
    texts: ['Recorded 12.38s @ 1280x820, 4 unique frames [video-self-verified]'],
    prNumber: '8247',
    videoProbe: { uniqueFrames: 4, durationSec: 12.38, isStatic: false },
  });
  assert.equal(validVideo.ok, true);
});

test('CLI rejects mislabeled [no-visual-change] on real git style diff and allows non-visual refactor (#8247)', (t) => {
  const { dir, git, baseSha } = initRepo(t);
  mkdirSync(join(dir, 'apps/nsh/src/components'), { recursive: true });
  writeFileSync(
    join(dir, 'apps/nsh/src/components/Card.tsx'),
    'export const Card = () => <View class="p-4"><Text>Card</Text></View>;\n',
  );
  git(['add', 'apps/nsh/src/components/Card.tsx']);
  git(['commit', '-m', 'feat(nsh): add styled card']);

  const optOutFile = join(dir, 'pr-optout.md');
  writeFileSync(optOutFile, '[no-visual-change: refactor only]\n');
  const mislabeledRun = spawnSync(
    process.execPath,
    [
      GATE_SCRIPT,
      '--root',
      dir,
      '--base',
      baseSha,
      '--event',
      'pull_request',
      '--pr-title',
      'refactor(nsh): card cleanup',
      '--pr-body-file',
      optOutFile,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(mislabeledRun.status, 1);
  assert.match(mislabeledRun.stderr, /\[no-visual-change\] rejected/);
});

test('auto-skips pure non-visual apps/nsh diffs without screenshot or [no-visual-change] (#8432)', () => {
  const apiStoreImportDiff = [
    'diff --git a/apps/nsh/src/api/types.ts b/apps/nsh/src/api/types.ts',
    '--- a/apps/nsh/src/api/types.ts',
    '+++ b/apps/nsh/src/api/types.ts',
    '@@ -1 +1 @@',
    '+export type FooId = string;',
    'diff --git a/apps/nsh/src/lib/helper.ts b/apps/nsh/src/lib/helper.ts',
    '--- a/apps/nsh/src/lib/helper.ts',
    '+++ b/apps/nsh/src/lib/helper.ts',
    '@@ -4 +4 @@',
    '-export const trim = (s: string) => s.trim();',
    '+export const trim = (s: string) => s.trimEnd();',
    'diff --git a/apps/nsh/src/store/state.ts b/apps/nsh/src/store/state.ts',
    '--- a/apps/nsh/src/store/state.ts',
    '+++ b/apps/nsh/src/store/state.ts',
    '@@ -2 +2 @@',
    '+export const count = signal<number>(0);',
    'diff --git a/apps/nsh/src/features/settings/Row.tsx b/apps/nsh/src/features/settings/Row.tsx',
    '--- a/apps/nsh/src/features/settings/Row.tsx',
    '+++ b/apps/nsh/src/features/settings/Row.tsx',
    '@@ -1 +1 @@',
    '-import { oldFn } from "../../lib/old";',
    '+import { newFn } from "../../lib/new";',
  ].join('\n');

  const res = evaluateVisualEvidence({
    changedFiles: [
      'apps/nsh/src/api/types.ts',
      'apps/nsh/src/lib/helper.ts',
      'apps/nsh/src/store/state.ts',
      'apps/nsh/src/features/settings/Row.tsx',
    ],
    diffText: apiStoreImportDiff,
    prTitle: 'refactor(nsh): clean up api/store imports',
    prBody: 'Pure refactor with no visual change marker and no screenshots.',
  });
  assert.equal(res.ok, true);
  assert.match(res.reason, /auto-skipped non-visual/i);

  // PascalCase JSX component tags still count as visual changes (never silently skipped).
  const customJsxDiff = [
    'diff --git a/apps/nsh/src/features/settings/Row.tsx b/apps/nsh/src/features/settings/Row.tsx',
    '--- a/apps/nsh/src/features/settings/Row.tsx',
    '+++ b/apps/nsh/src/features/settings/Row.tsx',
    '@@ -10 +10 @@',
    '+  return <MacButton label="Save" />;',
  ].join('\n');
  assert.deepEqual(detectVisualDiffFiles(customJsxDiff), [
    'apps/nsh/src/features/settings/Row.tsx',
  ]);
});

test('enforces paired before/after or compare- artifact (or [new-surface: ...]) immediately (#8432)', () => {
  assert.equal(findNewSurfaceReason(['[new-surface: brand new modal]']), 'brand new modal');
  assert.equal(findNewSurfaceReason(['[new-surface: ]']), null);
  assert.equal(
    hasPairedBeforeAfterEvidence({
      texts: ['Attached compare clip'],
      evidenceUrls: ['https://example.test/pr-8432/compare-before-after.mp4'],
      videoUrls: ['https://example.test/pr-8432/compare-before-after.mp4'],
    }),
    true,
  );
  assert.equal(
    hasPairedBeforeAfterEvidence({
      texts: ['改前: https://example.test/b.png 改后: https://example.test/a.png'],
      evidenceUrls: ['https://example.test/b.png', 'https://example.test/a.png'],
      videoUrls: [],
    }),
    true,
  );
  assert.equal(
    hasPairedBeforeAfterEvidence({
      texts: ['Only after: https://example.test/after.mp4'],
      evidenceUrls: ['https://example.test/after.mp4'],
      videoUrls: ['https://example.test/after.mp4'],
    }),
    false,
  );

  const uiFiles = ['apps/nsh/src/features/settings/Banner.tsx'];
  const afterOnlyVideo = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prTitle: 'fix(nsh): align banner spacing',
    prBody: 'https://example.test/pr-8432/recording-8432.mp4\n[video-self-verified]',
  });
  assert.equal(afterOnlyVideo.ok, false);
  assert.match(afterOnlyVideo.reason, /before\/after|compare-/i);
  assert.match(afterOnlyVideo.reason, /macmini-nsh-compare\.sh/);

  const afterOnlyStatic = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prTitle: 'fix(nsh): tweak copy',
    prBody:
      '![after](https://example.test/after.png)\n[nsh-screenshot-verified]\n[static-ui-only: copy tweak]',
  });
  assert.equal(afterOnlyStatic.ok, false);
  assert.match(afterOnlyStatic.reason, /before\/after|compare-/i);

  const pairedBeforeAfter = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prTitle: 'fix(nsh): align banner spacing',
    prBody:
      'Before: https://example.test/before.mp4\nAfter: https://example.test/after.mp4\n[video-self-verified]',
  });
  assert.equal(pairedBeforeAfter.ok, true);

  const compareMp4 = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prTitle: 'fix(nsh): align banner spacing',
    prBody: 'https://example.test/pr-8432/compare-before-after.mp4\n[video-self-verified]',
  });
  assert.equal(compareMp4.ok, true);

  const comparePngStatic = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prTitle: 'fix(nsh): tweak copy',
    prBody:
      '![compare](https://example.test/compare-banner.png)\n[nsh-screenshot-verified]\n[static-ui-only: copy tweak]',
  });
  assert.equal(comparePngStatic.ok, true);

  const newSurfacePass = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prTitle: 'feat(nsh): brand new modal',
    prBody:
      'https://example.test/pr-8432/modal.mp4\n[video-self-verified]\n[new-surface: brand new modal]',
  });
  assert.equal(newSurfacePass.ok, true);
});

test('rejects diffPct=0% and flicker failure markers in visual evidence (#8432)', () => {
  const uiFiles = ['apps/nsh/src/features/settings/Banner.tsx'];
  const zeroDiffText = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prTitle: 'fix(nsh): adjust padding',
    prBody: 'https://example.test/compare-before-after.mp4 (diffPct=0%)\n[video-self-verified]',
  });
  assert.equal(zeroDiffText.ok, false);
  assert.match(zeroDiffText.reason, /diffPct|0% pixel diff/i);

  const zeroDiffAllowedOnNewSurface = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prTitle: 'feat(nsh): brand new screen',
    prBody:
      'https://example.test/after.mp4 (0% pixel diff)\n[video-self-verified]\n[new-surface: brand new screen]',
  });
  assert.equal(zeroDiffAllowedOnNewSurface.ok, true);

  const flickerMarker = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prTitle: 'fix(nsh): adjust padding',
    prBody:
      'https://example.test/compare-before-after.mp4 layout_shift_flicker detected\n[video-self-verified]',
  });
  assert.equal(flickerMarker.ok, false);
  assert.match(flickerMarker.reason, /flicker/i);

  const emptyFlash = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prTitle: 'fix(nsh): adjust padding',
    prBody:
      'https://example.test/compare-before-after.mp4 empty_flash_frame\n[video-self-verified]',
  });
  assert.equal(emptyFlash.ok, false);
  assert.match(emptyFlash.reason, /empty_flash_frame|flicker/i);

  const afterFlickerFalse = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prTitle: 'fix(nsh): adjust padding',
    prBody:
      'https://example.test/compare-before-after.mp4 afterFlicker.ok=false\n[video-self-verified]',
  });
  assert.equal(afterFlickerFalse.ok, false);
  assert.match(afterFlickerFalse.reason, /flicker/i);

  const probeZeroAndFlicker = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prTitle: 'fix(nsh): adjust padding',
    prBody: 'https://example.test/compare-before-after.mp4\n[video-self-verified]',
    videoProbe: {
      uniqueFrames: 4,
      durationSec: 8,
      isStatic: false,
      maxDiffPct: 0,
      flickerOk: false,
    },
  });
  assert.equal(probeZeroAndFlicker.ok, false);
  assert.match(probeZeroAndFlicker.reason, /maxDiffPct=0/);
  assert.match(probeZeroAndFlicker.reason, /flickerOk=false/);
});

test('enforces assertZeroLayoutShift / assertStableAcrossTransition when editing fallible 3-state UI (#8432)', () => {
  const fallibleDiff = [
    'diff --git a/apps/nsh/src/features/settings/LimitRow.tsx b/apps/nsh/src/features/settings/LimitRow.tsx',
    '--- a/apps/nsh/src/features/settings/LimitRow.tsx',
    '+++ b/apps/nsh/src/features/settings/LimitRow.tsx',
    '@@ -12 +12 @@',
    '+  const action = useFallibleAction();',
    '+  return <InlineErrorSlot message={action.error()} />;',
  ].join('\n');

  const missingCls = evaluateFallibleLayoutStability({
    changedFiles: ['apps/nsh/src/features/settings/LimitRow.tsx'],
    diffText: fallibleDiff,
    testDiffText: '',
    testFilesContent: [],
  });
  assert.equal(missingCls.ok, false);
  assert.match(missingCls.reason, /assertZeroLayoutShift|assertStableAcrossTransition/);

  const importOnlyDiff = [
    'diff --git a/apps/nsh/src/features/settings/LimitRow.tsx b/apps/nsh/src/features/settings/LimitRow.tsx',
    '--- a/apps/nsh/src/features/settings/LimitRow.tsx',
    '+++ b/apps/nsh/src/features/settings/LimitRow.tsx',
    '@@ -1 +1 @@',
    '+import { InlineErrorSlot } from "../../ui/feedback";',
  ].join('\n');
  assert.equal(
    evaluateFallibleLayoutStability({
      changedFiles: ['apps/nsh/src/features/settings/LimitRow.tsx'],
      diffText: importOnlyDiff,
    }).ok,
    true,
  );

  const withClsTest = evaluateFallibleLayoutStability({
    changedFiles: [
      'apps/nsh/src/features/settings/LimitRow.tsx',
      'apps/nsh/test/settings/LimitRow.test.tsx',
    ],
    diffText: fallibleDiff,
    testDiffText: '+  assertZeroLayoutShift(before, after, 1);',
    testFilesContent: [],
  });
  assert.equal(withClsTest.ok, true);

  const gateBlocksMissingClsEvenWithCompareVideo = evaluateVisualEvidence({
    changedFiles: ['apps/nsh/src/features/settings/LimitRow.tsx'],
    diffText: fallibleDiff,
    prTitle: 'fix(nsh): add inline error state',
    prBody: 'https://example.test/compare-before-after.mp4\n[video-self-verified]',
  });
  assert.equal(gateBlocksMissingClsEvenWithCompareVideo.ok, false);
  assert.match(
    gateBlocksMissingClsEvenWithCompareVideo.reason,
    /assertZeroLayoutShift|assertStableAcrossTransition/,
  );

  const gatePassesWithClsAndCompareVideo = evaluateVisualEvidence({
    changedFiles: [
      'apps/nsh/src/features/settings/LimitRow.tsx',
      'apps/nsh/test/settings/LimitRow.test.tsx',
    ],
    diffText: fallibleDiff,
    testFilesContent: ['await assertStableAcrossTransition(app, opts, async () => {});'],
    prTitle: 'fix(nsh): add inline error state',
    prBody: 'https://example.test/compare-before-after.mp4\n[video-self-verified]',
  });
  assert.equal(gatePassesWithClsAndCompareVideo.ok, true);
});

test('requires richTimelineFixture coverage when editing timeline rendering files (#8580)', () => {
  const timelineDiff = [
    'diff --git a/apps/nsh/src/features/conversation/ConversationSurface.tsx b/apps/nsh/src/features/conversation/ConversationSurface.tsx',
    '--- a/apps/nsh/src/features/conversation/ConversationSurface.tsx',
    '+++ b/apps/nsh/src/features/conversation/ConversationSurface.tsx',
    '@@ -10,1 +10,1 @@',
    '-  return <View class="flex-1" />;',
    '+  return <View class="flex-1 bg-background" />;',
  ].join('\n');

  const trivialStubTest = [
    'import { test } from "nsh/test";',
    'test("stub", async () => {',
    '  const msg = "All checks are green on main.";',
    '});',
  ].join('\n');

  const blocksTrivialStub = evaluateVisualEvidence({
    changedFiles: [
      'apps/nsh/src/features/conversation/ConversationSurface.tsx',
      'apps/nsh/test/conversation/ConversationSurface.test.tsx',
    ],
    diffText: timelineDiff,
    testFilesContent: [trivialStubTest],
    prTitle: 'fix(nsh): polish ConversationSurface timeline spacing',
    prBody: 'https://example.test/compare-before-after.mp4\n[video-self-verified]',
  });
  assert.equal(blocksTrivialStub.ok, false);
  assert.match(blocksTrivialStub.reason, /richTimelineFixture/);

  const passesWithRichFixture = evaluateVisualEvidence({
    changedFiles: [
      'apps/nsh/src/features/conversation/ConversationSurface.tsx',
      'apps/nsh/test/conversation/ConversationSurface.test.tsx',
    ],
    diffText: timelineDiff,
    testFilesContent: [
      'import { createRichTimelineFixture } from "./rich-timeline-fixture";',
      'const fixture = createRichTimelineFixture();',
    ],
    prTitle: 'fix(nsh): polish ConversationSurface timeline spacing',
    prBody: 'https://example.test/compare-before-after.mp4\n[video-self-verified]',
  });
  assert.equal(passesWithRichFixture.ok, true);
});

test('allows sub-1% non-zero maxDiffPct while still rejecting zero maxDiffPct (#9185)', () => {
  const uiFiles = ['apps/nsh/src/features/settings/Banner.tsx'];
  for (const sample of [
    'maxDiffPct=0.48%',
    'maxDiffPct=0.05%',
    'maxDiffPct=0.001%',
    'maxDiffPct: 0.48',
    'diffPct=0.48%',
  ]) {
    const res = evaluateVisualEvidence({
      changedFiles: uiFiles,
      prTitle: 'fix(nsh): adjust spacing',
      prBody: `https://example.test/compare-before-after.mp4 (${sample})\n[video-self-verified]`,
    });
    assert.equal(res.ok, true, `expected ${sample} to pass, got: ${res.reason}`);
  }
  for (const zeroSample of [
    'maxDiffPct=0',
    'maxDiffPct=0%',
    'maxDiffPct=0.0%',
    'maxDiffPct=0.00%',
    'maxDiffPct: 0.00',
  ]) {
    const res = evaluateVisualEvidence({
      changedFiles: uiFiles,
      prTitle: 'fix(nsh): adjust spacing',
      prBody: `https://example.test/compare-before-after.mp4 (${zeroSample})\n[video-self-verified]`,
    });
    assert.equal(res.ok, false, `expected ${zeroSample} to fail`);
    assert.match(res.reason, /maxDiffPct=0/);
  }
});
