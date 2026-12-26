import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  evaluateVisualEvidence,
  findEvidenceUrls,
  findNoVisualChangeReason,
  hasVerificationMarker,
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

test('isNshUiPath matches apps/nsh UI files and ignores tests and non-UI paths', () => {
  assert.equal(isNshUiPath('apps/nsh/src/components/UpdatedNotice.tsx'), true);
  assert.equal(isNshUiPath('apps/nsh/src/ui/primitives.tsx'), true);
  assert.equal(isNshUiPath('apps/nsh/src/mobile/Home.tsx'), true);
  assert.equal(isNshUiPath('apps/nsh/src/store/app-store.ts'), true);
  assert.equal(isNshUiPath('apps/nsh/src/hooks/use-theme.ts'), true);
  assert.equal(isNshUiPath('apps/nsh/src/App.tsx'), true);
  assert.equal(isNshUiPath('apps/nsh/App.tsx'), true);

  assert.equal(isNshUiPath('apps/nsh/src/components/UpdatedNotice.test.tsx'), false);
  assert.equal(isNshUiPath('apps/nsh/src/ui/button.spec.ts'), false);
  assert.equal(isNshUiPath('apps/nsh/src/store/app-store.test.ts'), false);
  assert.equal(isNshUiPath('apps/nsh/src/hooks/use-theme.spec.ts'), false);
  assert.equal(isNshUiPath('apps/nsh/src/api/types.ts'), false);
  assert.equal(isNshUiPath('scripts/gates/nsh-visual-evidence-gate.mjs'), false);
  assert.equal(isNshUiPath('apps/server/src/index.ts'), false);
});

test('findEvidenceUrls recognizes cairn-evidence, user-attachments, and media URLs', () => {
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
});

test('hasVerificationMarker and findNoVisualChangeReason validate markers strictly', () => {
  assert.equal(hasVerificationMarker(['[nsh-screenshot-verified]']), true);
  assert.equal(hasVerificationMarker(['[video-self-verified]']), true);
  assert.equal(hasVerificationMarker(['looks good to me']), false);

  assert.equal(
    findNoVisualChangeReason(['[no-visual-change: rename internal prop]']),
    'rename internal prop',
  );
  assert.equal(findNoVisualChangeReason(['[no-visual-change: ]']), null);
  assert.equal(findNoVisualChangeReason(['[no-visual-change:]']), null);
});

test('parseCommentsContent parses GitHub JSON comment arrays and plain text', () => {
  assert.deepEqual(parseCommentsContent(JSON.stringify([{ body: 'first' }, { body: 'second' }])), [
    'first',
    'second',
  ]);
  assert.deepEqual(parseCommentsContent('plain text comment'), ['plain text comment']);
  assert.deepEqual(parseCommentsContent('   '), []);
});

test('evaluateVisualEvidence enforces evidence URL and marker for UI changes', () => {
  const uiFiles = ['apps/nsh/src/components/UpdatedNotice.tsx'];
  assert.equal(
    evaluateVisualEvidence({ changedFiles: uiFiles, eventName: 'merge_group' }).ok,
    true,
  );
  assert.equal(evaluateVisualEvidence({ changedFiles: uiFiles, isDraft: true }).ok, true);
  assert.equal(evaluateVisualEvidence({ changedFiles: ['scripts/foo.mjs'] }).ok, true);

  const missingBoth = evaluateVisualEvidence({ changedFiles: uiFiles, prBody: 'UI tweak' });
  assert.equal(missingBoth.ok, false);
  assert.match(missingBoth.reason, /visual evidence URL/);
  assert.match(missingBoth.reason, /verification marker/);

  const missingMarker = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prBody: 'https://example.com/after.png',
  });
  assert.equal(missingMarker.ok, false);
  assert.match(missingMarker.reason, /verification marker/);

  const missingUrl = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prBody: '[nsh-screenshot-verified]',
  });
  assert.equal(missingUrl.ok, false);
  assert.match(missingUrl.reason, /visual evidence URL/);

  const passCombined = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prBody: 'https://github.com/user-attachments/assets/abc-123',
    prComments: ['Verified clip [video-self-verified]'],
  });
  assert.equal(passCombined.ok, true);

  const passOptOut = evaluateVisualEvidence({
    changedFiles: uiFiles,
    prBody: '[no-visual-change: pure helper extraction with identical rendered output]',
  });
  assert.equal(passOptOut.ok, true);
});

test('CLI passes non-UI diffs, fails UI diffs without evidence, and reads body/comments files', (t) => {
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

  const failRun = spawnSync(
    process.execPath,
    [GATE_SCRIPT, '--root', dir, '--base', baseSha, '--event', 'pull_request'],
    { encoding: 'utf8' },
  );
  assert.equal(failRun.status, 1);
  assert.match(failRun.stderr, /FAIL: apps\/nsh UI files changed/);

  const bodyFile = join(dir, 'pr-body.md');
  const commentsFile = join(dir, 'pr-comments.json');
  writeFileSync(
    bodyFile,
    'Screenshot: https://raw.githubusercontent.com/xiechimon/cairn-evidence/main/qa/banner.png\n',
  );
  writeFileSync(commentsFile, JSON.stringify([{ body: '[nsh-screenshot-verified]' }]));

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
      '--pr-body-file',
      bodyFile,
      '--pr-comments-file',
      commentsFile,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(passRun.status, 0, passRun.stderr);
  assert.match(passRun.stdout, /PASS \(visual evidence URL and verification marker found/);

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
  const withEvidence = '![after](https://example.test/after.png)\n[nsh-screenshot-verified]';
  const run = (eventBody, liveBody) =>
    runNshVisualEvidenceGate({
      rootDir: dir,
      baseRef: baseSha,
      eventName: 'pull_request',
      prBody: eventBody,
      repo: 'cairn-workspace/cairn',
      prNumber: '123',
      fetchTexts: () => ({ body: liveBody, comments: [] }),
      log: () => {},
      error: () => {},
    }).code;
  assert.equal(run('No evidence yet', withEvidence), 0);
  assert.equal(run(withEvidence, 'Evidence removed'), 1);
});
