import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import '../ops/verify/macmini-nsh-verify.test.mjs';
import {
  evaluateVisualEvidence,
  findEvidenceUrls,
  findNoVisualChangeReason,
  findStaticUiOnlyReason,
  findVideoUrls,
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
  assert.equal(isNshUiPath('apps/nsh/src/api/types.ts'), false);
  assert.equal(isNshUiPath('scripts/gates/nsh-visual-evidence-gate.mjs'), false);
  assert.equal(isNshUiPath('apps/server/src/index.ts'), false);
});

test('isNonInteractivePrTitle matches chore, docs, refactor, and test prefixes only', () => {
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
  assert.match(pr7744PngOnly.reason, /apps\/nsh\/AGENTS\.md/);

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
    prBody: 'https://raw.githubusercontent.com/xiechimon/cairn-evidence/main/qa/pr-7744.mp4',
    prComments: ['Verified interaction [video-self-verified]'],
  });
  assert.equal(passWithMp4.ok, true);

  const passWithWebm = evaluateVisualEvidence({
    changedFiles: ['apps/nsh/App.tsx'],
    prTitle: 'fix(nsh): navigation transition',
    prBody: 'https://example.test/demo.webm\n[video-self-verified]',
  });
  assert.equal(passWithWebm.ok, true);

  const passWithVideoTag = evaluateVisualEvidence({
    changedFiles: ['apps/nsh/src/mobile/Home.tsx'],
    prTitle: 'feat(nsh): mobile swipe action',
    prBody: '<video src="https://github.com/user-attachments/assets/abc-123"></video>',
    prComments: ['[video-self-verified]'],
  });
  assert.equal(passWithVideoTag.ok, true);

  const passStaticUiOnly = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prTitle: 'feat(nsh): tweak copy token',
    prBody:
      '![after](https://example.test/after.png)\n[nsh-screenshot-verified]\n[static-ui-only: pure copy and color token update]',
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
    prBody: '![after](https://example.test/after.png)\n[nsh-screenshot-verified]',
  });
  assert.equal(passChoreWithPng.ok, true);

  const passStoreHookWithPng = evaluateVisualEvidence({
    changedFiles: ['apps/nsh/src/store/app-store.ts'],
    prTitle: 'feat(nsh): update store slice',
    prBody: '![after](https://example.test/after.png)\n[nsh-screenshot-verified]',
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
    'export const Banner = () => null;\n',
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
  assert.match(pngOnlyFailRun.stderr, /apps\/nsh\/AGENTS\.md/);
  assert.match(pngOnlyFailRun.stderr, /scripts\/ops\/verify\/macmini-nsh-verify\.mjs/);
  assert.match(pngOnlyFailRun.stderr, /macmini-nsh-record\.sh/);
  assert.match(pngOnlyFailRun.stderr, /ios-nsh-record\.sh/);

  writeFileSync(
    bodyFile,
    'Video: https://raw.githubusercontent.com/xiechimon/cairn-evidence/main/qa/banner.mp4\n',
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
  const optOutRun = spawnSync(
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
  writeFileSync(join(dir, 'apps/nsh/src/ui/Badge.tsx'), 'export const Badge = () => null;\n');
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
  writeFileSync(join(dir, 'apps/nsh/src/ui/Badge.tsx'), 'export const Badge = () => null;\n');
  git(['add', 'apps/nsh/src/ui/Badge.tsx']);
  git(['commit', '-m', 'feat(nsh): add badge']);
  const withVideoEvidence = 'https://example.test/after.mp4\n[video-self-verified]';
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
