#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchPullRequestTexts } from './pull-request-texts.mjs';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');
const ZERO_SHA_RE = /^0+$/;
const UI_PATH_RE = /^apps\/nsh\/(?:src\/.+|App\.tsx)$/;
const INTERACTIVE_UI_PATH_RE =
  /^apps\/nsh\/(?:src\/(?:components|features|ui|mobile)\/.+|src\/App\.tsx|App\.tsx)$/;
const NON_INTERACTIVE_PR_TITLE_RE = /^(?:arch|chore|docs|refactor|test)(?:\([^)]*\))?!?:/i;
const TEST_FILE_RE = /(?:^|\/)__tests__\/|\.(?:test|spec)\.[^/]+$/i;
const STYLE_FILE_RE =
  /\.(?:css|scss|less|styl)$|(?:^|\/)(?:surface-tokens|design-tokens|theme|typography)\.[^/]+$/i;
const PURE_NON_VISUAL_LINE_RE =
  /^\s*(?:import\b|export\s+(?:type\b|\*|\{)|type\s+[A-Za-z0-9_$]+\s*=|interface\s+[A-Za-z0-9_$]+)/;
const VISUAL_LINE_PATTERNS = [
  /\b(?:class|className|style)\s*=/,
  /<\/?(?:View|Text|Button|Image|Video|WebView|ScrollView|TextInput|Icon|Spinner|Skeleton|div|span|p|h[1-6]|button|input|img|svg|path)\b/,
  /(?:^|[=(?:{,\s])<\/?[A-Z][A-Za-z0-9_.]*(?:\s|\/?>|$)/,
  /\b(?:backgroundColor|background|borderColor|borderRadius|borderWidth|fontSize|fontWeight|lineHeight|letterSpacing|padding|paddingTop|paddingBottom|paddingLeft|paddingRight|paddingHorizontal|paddingVertical|margin|marginTop|marginBottom|marginLeft|marginRight|marginHorizontal|marginVertical|gap|rowGap|columnGap|opacity|shadow|zIndex|flexDirection|justifyContent|alignItems|alignSelf|aspectRatio)\s*:/,
  /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(/,
];
const FALLIBLE_UI_PATH_RE = /^apps\/nsh\/src\/.+\.tsx$/i;
const NSH_TEST_TSX_RE = /^apps\/nsh\/test\/.+\.test\.tsx$/i;
const FALLIBLE_PRIMITIVE_RE =
  /\b(?:useFallibleAction|InlineError|InlineErrorSlot|InlineActionFeedback)\b/;
const CLS_ASSERT_RE = /\b(?:assertZeroLayoutShift|assertStableAcrossTransition)\b/;
const COMPARE_URL_RE =
  /(?:\/compare-[^/?#]+\.(?:png|jpe?g|webp|mp4|webm|mov)|compare-before-after)/i;
const BEFORE_MARKER_RE = /\b(?:before|baseline|pre-fix)\b|改前/i;
const AFTER_MARKER_RE = /\b(?:after|post-fix)\b|改后/i;
const ZERO_DIFF_SIGNALS = [
  { re: /\bdiffPct\s*[:=]\s*0(?:\.0+)?%/i, label: 'diffPct=0% (zero visual change)' },
  {
    re: /\bmaxDiffPct\s*[:=]\s*0(?:\.0+)?(?![.\d])%?(?![.\w])/i,
    label: 'maxDiffPct=0 (zero visual change)',
  },
  { re: /\b0(?:\.0+)?%\s+pixel\s+diff\b/i, label: '0% pixel diff (zero visual change)' },
];
const FLICKER_FAILURE_SIGNALS = [
  { re: /\blayout_shift_flicker\b/i, label: 'layout_shift_flicker detected' },
  { re: /\bempty_flash_frame\b/i, label: 'empty_flash_frame detected' },
  { re: /\bflicker_failed\b/i, label: 'flicker_failed detected' },
  { re: /\b(?:after)?[Ff]licker\.ok\s*[:=]\s*false\b/, label: 'flicker probe failed (ok=false)' },
];
const VIDEO_PR_REF_RE = /(?:\/pr-(\d+)\/|recording-(\d+)\.(?:mp4|webm|mov))/gi;
const STATIC_VIDEO_SIGNALS = [
  { re: /\bALLOW_STATIC_VIDEO\s*=\s*1\b/i, label: 'ALLOW_STATIC_VIDEO=1 static-frame bypass' },
  { re: /--allow-static-video\b/i, label: '--allow-static-video static-frame bypass' },
  { re: /\buniqueFrames\s*=\s*[01]\b/i, label: 'uniqueFrames<=1 (zero-motion capture)' },
  { re: /\b[01]\s+unique\s+frames?\b/i, label: '0/1 unique frames (zero-motion capture)' },
  { re: /\bunique\s+frames?\s*[:=]\s*[01]\b/i, label: 'unique frames<=1 (zero-motion capture)' },
  {
    re: /\ball\s+\d+\s+keyframes?\s+are\s+(?:byte-)?identical\b/i,
    label: 'identical keyframes (static capture)',
  },
  { re: /\bzero[- ]motion\b/i, label: 'zero-motion video' },
  { re: /\bfrozen\s+frame\b/i, label: 'frozen frame video' },
  {
    re: /\b(?:idle|static)\s+(?:\d+(?:\.\d+)?s\s+)?(?:desktop|video|recording|capture)\b/i,
    label: 'static/idle video recording',
  },
];
const EVIDENCE_URL_RE =
  /https?:\/\/[^\s)>"'\]]*(?:(?:cairn-evidence|user-attachments\/assets)[^\s)>"'\]]*|\.(?:png|jpe?g|webp|mp4|webm|mov)(?:[?#][^\s)>"'\]]*)?(?=$|[\s)>"'\]]))/gi;
const VIDEO_URL_RE =
  /https?:\/\/[^\s)>"'\]]+\.(?:mp4|webm|mov)(?:[?#][^\s)>"'\]]*)?(?=$|[\s)>"'\]])/gi;
const VIDEO_TAG_SRC_RE = /<video\b[^>]*\bsrc\s*=\s*["'](https?:\/\/[^"'\s>]+)["']/gi;
const VERIFICATION_MARKER_RE = /\[(?:nsh-screenshot-verified|video-self-verified)\]/i;
const VIDEO_VERIFICATION_MARKER_RE = /\[video-self-verified\]/i;
const NO_VISUAL_CHANGE_RE = /\[no-visual-change:\s*([^\]]*?)\s*\]/i;
const NEW_SURFACE_RE = /\[new-surface:\s*([^\]]*?)\s*\]/i;
const STATIC_UI_ONLY_RE = /\[static-ui-only:\s*([^\]]*?)\s*\]/i;
const TIMELINE_UI_PATH_RE =
  /^apps\/nsh\/src\/features\/conversation\/(?:(?:ConversationSurface|ConversationChiefTranscript|ConversationOarTranscript|WorkTrace)\.tsx|conversation-timeline\.ts)$/i;
const RICH_TIMELINE_FIXTURE_RE = /\b(?:richTimelineFixture|createRichTimelineFixture)\b/;
const DOC_POINTERS = 'docs/ops/verification-3-layer.md, AGENTS.md';
const VIDEO_REMEDIATION =
  'Remediation: capture paired before/after macOS evidence via `node scripts/ops/verify/macmini-nsh-verify.mjs compare <test-relpath> --base origin/main` (repo-local, no PR required) or external fleet `$HOME/cairn-qa/macmini-nsh-compare.sh <PR> <test-relpath>` (legacy single-run: `$HOME/cairn-qa/macmini-nsh-record.sh` / `$HOME/cairn-qa/ios-nsh-record.sh`), attach `compare-before-after.mp4` (or paired before+after URLs) plus `[video-self-verified]`, or add `[new-surface: <reason>]` for brand-new screens / `[static-ui-only: <reason>]` (with paired screenshot + `[nsh-screenshot-verified]`).';
const VISUAL_REMEDIATION =
  'Remediation: capture paired before/after macOS screenshots via `node scripts/ops/verify/macmini-nsh-verify.mjs compare <test-relpath> --base origin/main` (repo-local, no PR required) or external fleet `$HOME/cairn-qa/macmini-nsh-compare.sh <PR> <test-relpath>` (or `$HOME/cairn-qa/macmini-nsh-screenshot.sh` / `$HOME/cairn-qa/ios-nsh-screenshot.sh`), attach `compare-*.png` or paired before+after URLs plus `[nsh-screenshot-verified]` (or `[video-self-verified]`), or add `[new-surface: <reason>]` for brand-new screens.';

function runGit(rootDir, args) {
  return execFileSync('git', args, {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function isNshUiPath(filePath) {
  const normalized = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (TEST_FILE_RE.test(normalized)) {
    return false;
  }
  return UI_PATH_RE.test(normalized);
}

export function isInteractiveNshUiPath(filePath) {
  const normalized = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (TEST_FILE_RE.test(normalized)) {
    return false;
  }
  return INTERACTIVE_UI_PATH_RE.test(normalized);
}

export function isNonInteractivePrTitle(prTitle = '') {
  return typeof prTitle === 'string' && NON_INTERACTIVE_PR_TITLE_RE.test(prTitle.trim());
}

export function listChangedUiFiles(changedFiles = []) {
  return changedFiles.filter((filePath) => typeof filePath === 'string' && isNshUiPath(filePath));
}

export function listChangedInteractiveUiFiles(changedFiles = []) {
  return changedFiles.filter(
    (filePath) => typeof filePath === 'string' && isInteractiveNshUiPath(filePath),
  );
}

export function detectVisualDiffFiles(diffText = '') {
  if (typeof diffText !== 'string' || diffText.length === 0) return [];
  const visualFiles = new Set();
  const sections = diffText.split(/^diff --git /m).slice(1);
  for (const section of sections) {
    const headerEnd = section.indexOf('\n');
    const header = headerEnd === -1 ? section : section.slice(0, headerEnd);
    const headerMatch = /^a\/(.+?)\s+b\/(.+)$/.exec(header.trim());
    if (!headerMatch) continue;
    const filePath = headerMatch[2].replaceAll('\\', '/').replace(/^\.\//, '');
    if (!isNshUiPath(filePath)) continue;
    if (/^deleted file mode\b/m.test(section)) continue;
    const isStyleFile = STYLE_FILE_RE.test(filePath);
    const lines = section.split('\n');
    for (const line of lines) {
      if (
        (!line.startsWith('+') && !line.startsWith('-')) ||
        line.startsWith('+++') ||
        line.startsWith('---')
      ) {
        continue;
      }
      const content = line.slice(1);
      if (content.trim().length === 0) continue;
      if (PURE_NON_VISUAL_LINE_RE.test(content)) continue;
      if (isStyleFile || VISUAL_LINE_PATTERNS.some((pattern) => pattern.test(content))) {
        visualFiles.add(filePath);
        break;
      }
    }
  }
  return [...visualFiles];
}

export function extractVideoPrNumbers(url) {
  if (typeof url !== 'string' || url.length === 0) return [];
  const nums = new Set();
  VIDEO_PR_REF_RE.lastIndex = 0;
  let match = VIDEO_PR_REF_RE.exec(url);
  while (match !== null) {
    const num = match[1] ?? match[2];
    if (num) nums.add(num);
    match = VIDEO_PR_REF_RE.exec(url);
  }
  return [...nums];
}

export function evaluateVideoQuality({
  videoUrls = [],
  texts = [],
  prNumber = '',
  videoProbe = null,
  allowZeroDiff = false,
} = {}) {
  const issues = [];
  for (const text of texts) {
    if (typeof text !== 'string' || text.length === 0) continue;
    const sanitized = text.replace(STATIC_UI_ONLY_RE, '').replace(NEW_SURFACE_RE, '');
    for (const signal of STATIC_VIDEO_SIGNALS) {
      if (signal.re.test(sanitized)) {
        issues.push(signal.label);
      }
    }
    for (const signal of FLICKER_FAILURE_SIGNALS) {
      if (signal.re.test(sanitized)) {
        issues.push(signal.label);
      }
    }
    if (!allowZeroDiff) {
      for (const signal of ZERO_DIFF_SIGNALS) {
        if (signal.re.test(sanitized)) {
          issues.push(signal.label);
        }
      }
    }
  }
  const normalizedPr = String(prNumber ?? '').trim();
  if (/^\d+$/.test(normalizedPr) && videoUrls.length > 0) {
    const mismatched = [];
    let hasMatchingOrGeneric = false;
    for (const url of videoUrls) {
      const refNums = extractVideoPrNumbers(url);
      if (refNums.length === 0 || refNums.includes(normalizedPr)) {
        hasMatchingOrGeneric = true;
      } else {
        mismatched.push(...refNums);
      }
    }
    if (!hasMatchingOrGeneric && mismatched.length > 0) {
      issues.push(
        `unrelated PR video URL (references PR #${[...new Set(mismatched)].join(', #')} instead of PR #${normalizedPr})`,
      );
    }
  }
  if (videoProbe && typeof videoProbe === 'object') {
    if (videoProbe.isStatic === true) {
      issues.push('video probe flagged static/zero-motion recording');
    }
    if (typeof videoProbe.uniqueFrames === 'number' && videoProbe.uniqueFrames <= 1) {
      issues.push(`video probe reported uniqueFrames=${videoProbe.uniqueFrames} (must be >= 2)`);
    }
    if (typeof videoProbe.durationSec === 'number' && videoProbe.durationSec <= 0) {
      issues.push(`video probe reported invalid durationSec=${videoProbe.durationSec}`);
    }
    if (videoProbe.flickerOk === false) {
      issues.push('video probe reported flickerOk=false');
    }
    if (!allowZeroDiff && videoProbe.maxDiffPct === 0) {
      issues.push('video probe reported maxDiffPct=0 (zero visual change)');
    }
  }
  return { ok: issues.length === 0, issues: [...new Set(issues)] };
}

export function evaluateFallibleLayoutStability({
  diffText = '',
  testDiffText = '',
  testFilesContent = [],
} = {}) {
  if (typeof diffText !== 'string' || diffText.length === 0) {
    return { ok: true, files: [] };
  }
  const matchedFiles = [];
  const sections = diffText.split(/^diff --git /m).slice(1);
  for (const section of sections) {
    const headerEnd = section.indexOf('\n');
    const header = headerEnd === -1 ? section : section.slice(0, headerEnd);
    const headerMatch = /^a\/(.+?)\s+b\/(.+)$/.exec(header.trim());
    if (!headerMatch) continue;
    const filePath = headerMatch[2].replaceAll('\\', '/').replace(/^\.\//, '');
    if (TEST_FILE_RE.test(filePath) || !FALLIBLE_UI_PATH_RE.test(filePath)) continue;
    if (/^deleted file mode\b/m.test(section)) continue;
    const lines = section.split('\n');
    for (const line of lines) {
      if (!line.startsWith('+') || line.startsWith('+++')) continue;
      const content = line.slice(1);
      if (PURE_NON_VISUAL_LINE_RE.test(content)) continue;
      if (FALLIBLE_PRIMITIVE_RE.test(content)) {
        matchedFiles.push(filePath);
        break;
      }
    }
  }
  if (matchedFiles.length === 0) {
    return { ok: true, files: [] };
  }
  const hasClsInDiff = typeof testDiffText === 'string' && CLS_ASSERT_RE.test(testDiffText);
  const hasClsInContent =
    Array.isArray(testFilesContent) &&
    testFilesContent.some((content) => typeof content === 'string' && CLS_ASSERT_RE.test(content));
  if (hasClsInDiff || hasClsInContent) {
    return { ok: true, files: matchedFiles };
  }
  return {
    ok: false,
    files: matchedFiles,
    reason: `fallible 3-state UI edited in ${matchedFiles.join(', ')} without layout-stability assertions. Add \`assertZeroLayoutShift\` or \`assertStableAcrossTransition\` (from \`apps/nsh/test/assert-layout-stability.ts\`) to a changed \`apps/nsh/test/**/*.test.tsx\`. Docs: ${DOC_POINTERS}.`,
  };
}

export function listChangedTimelineUiFiles(changedFiles = []) {
  return changedFiles.filter((filePath) => TIMELINE_UI_PATH_RE.test(filePath));
}

export function evaluateTimelineVisualCoverage({
  changedFiles = [],
  testDiffText = '',
  testFilesContent = [],
} = {}) {
  const timelineFiles = listChangedTimelineUiFiles(changedFiles);
  if (timelineFiles.length === 0) {
    return { ok: true, files: [] };
  }
  const hasFixtureInDiff =
    typeof testDiffText === 'string' && RICH_TIMELINE_FIXTURE_RE.test(testDiffText);
  const hasFixtureInContent =
    Array.isArray(testFilesContent) &&
    testFilesContent.some(
      (content) => typeof content === 'string' && RICH_TIMELINE_FIXTURE_RE.test(content),
    );
  if (hasFixtureInDiff || hasFixtureInContent) {
    return { ok: true, files: timelineFiles };
  }
  return {
    ok: false,
    files: timelineFiles,
    reason: `timeline rendering UI edited in ${timelineFiles.join(', ')} without richTimelineFixture coverage. Wire \`richTimelineFixture\` or \`createRichTimelineFixture\` (from \`apps/nsh/test/conversation/rich-timeline-fixture.ts\`) into a changed \`apps/nsh/test/**/*.test.tsx\` instead of a text-only stub. Docs: ${DOC_POINTERS}.`,
  };
}

export function findEvidenceUrls(texts = []) {
  const found = [];
  for (const text of texts) {
    if (typeof text !== 'string' || text.length === 0) continue;
    const matches = text.match(EVIDENCE_URL_RE);
    if (matches) found.push(...matches);
  }
  return found;
}

export function findVideoUrls(texts = []) {
  const found = new Set();
  for (const text of texts) {
    if (typeof text !== 'string' || text.length === 0) continue;
    const directMatches = text.match(VIDEO_URL_RE);
    if (directMatches) {
      for (const match of directMatches) found.add(match);
    }
    VIDEO_TAG_SRC_RE.lastIndex = 0;
    let tagMatch = VIDEO_TAG_SRC_RE.exec(text);
    while (tagMatch !== null) {
      found.add(tagMatch[1]);
      tagMatch = VIDEO_TAG_SRC_RE.exec(text);
    }
  }
  return [...found];
}

export function hasVerificationMarker(texts = []) {
  return texts.some((text) => typeof text === 'string' && VERIFICATION_MARKER_RE.test(text));
}

export function hasVideoVerificationMarker(texts = []) {
  return texts.some((text) => typeof text === 'string' && VIDEO_VERIFICATION_MARKER_RE.test(text));
}

export function findNoVisualChangeReason(texts = []) {
  for (const text of texts) {
    if (typeof text !== 'string' || text.length === 0) continue;
    const match = NO_VISUAL_CHANGE_RE.exec(text);
    if (match && match[1].trim().length > 0) {
      return match[1].trim();
    }
  }
  return null;
}

export function findNewSurfaceReason(texts = []) {
  for (const text of texts) {
    if (typeof text !== 'string' || text.length === 0) continue;
    const match = NEW_SURFACE_RE.exec(text);
    if (match && match[1].trim().length > 0) {
      return match[1].trim();
    }
  }
  return null;
}

export function hasPairedBeforeAfterEvidence({
  texts = [],
  evidenceUrls = [],
  videoUrls = [],
} = {}) {
  const distinctUrls = [...new Set([...evidenceUrls, ...videoUrls])];
  if (distinctUrls.some((url) => COMPARE_URL_RE.test(url))) {
    return true;
  }
  if (distinctUrls.length < 2) {
    return false;
  }
  const combined = [...texts, ...distinctUrls].join('\n');
  return BEFORE_MARKER_RE.test(combined) && AFTER_MARKER_RE.test(combined);
}

export function findStaticUiOnlyReason(texts = []) {
  for (const text of texts) {
    if (typeof text !== 'string' || text.length === 0) continue;
    const match = STATIC_UI_ONLY_RE.exec(text);
    if (match && match[1].trim().length > 0) {
      return match[1].trim();
    }
  }
  return null;
}

export function parseCommentsContent(raw) {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed
          .map((item) => {
            if (typeof item === 'string') return item;
            if (item && typeof item === 'object' && typeof item.body === 'string') {
              return item.body;
            }
            return '';
          })
          .filter((entry) => entry.length > 0);
      }
    } catch {
      return [raw];
    }
  }
  return [raw];
}

export function evaluateVisualEvidence({
  changedFiles = [],
  diffText = '',
  testDiffText = '',
  testFilesContent = [],
  prNumber = '',
  prTitle = '',
  prBody = '',
  prComments = [],
  eventName = '',
  isDraft = false,
  videoProbe = null,
} = {}) {
  if (eventName === 'merge_group') {
    return { ok: true, skipped: true, reason: 'merge_group event is skipped' };
  }
  if (isDraft) {
    return { ok: true, skipped: true, reason: 'draft pull request is skipped' };
  }

  const uiFiles = listChangedUiFiles(changedFiles);
  if (uiFiles.length === 0) {
    return { ok: true, skipped: false, uiFiles, reason: 'no apps/nsh UI files changed' };
  }

  const clsCheck = evaluateFallibleLayoutStability({ diffText, testDiffText, testFilesContent });
  if (!clsCheck.ok) {
    return {
      ok: false,
      skipped: false,
      uiFiles,
      fallibleFiles: clsCheck.files,
      reason: clsCheck.reason,
    };
  }

  const texts = [prBody, ...prComments];
  const visualDiffFiles = detectVisualDiffFiles(diffText);
  const optOutReason = findNoVisualChangeReason(texts);
  if (optOutReason) {
    if (visualDiffFiles.length > 0) {
      return {
        ok: false,
        skipped: false,
        uiFiles,
        visualDiffFiles,
        optOutReason,
        reason: `[no-visual-change] rejected because layout/style/visual edits were detected in ${visualDiffFiles.join(', ')}. Docs: ${DOC_POINTERS}. ${VISUAL_REMEDIATION}`,
      };
    }
    return {
      ok: true,
      skipped: false,
      uiFiles,
      optOutReason,
      reason: `no-visual-change opt-out: ${optOutReason}`,
    };
  }

  if (diffText.trim().length > 0 && visualDiffFiles.length === 0) {
    return {
      ok: true,
      skipped: true,
      uiFiles,
      visualDiffFiles,
      reason: 'auto-skipped non-visual apps/nsh diff (no JSX/style/token edits detected)',
    };
  }

  const timelineCheck = evaluateTimelineVisualCoverage({
    changedFiles,
    testDiffText,
    testFilesContent,
  });
  if (!timelineCheck.ok) {
    return {
      ok: false,
      skipped: false,
      uiFiles,
      timelineFiles: timelineCheck.files,
      reason: timelineCheck.reason,
    };
  }

  const newSurfaceReason = findNewSurfaceReason(texts);
  const interactiveUiFiles = listChangedInteractiveUiFiles(changedFiles);
  const staticUiOnlyReason = findStaticUiOnlyReason(texts);
  const requiresInteractiveVideo =
    interactiveUiFiles.length > 0 && !isNonInteractivePrTitle(prTitle) && !staticUiOnlyReason;

  if (requiresInteractiveVideo) {
    const videoUrls = findVideoUrls(texts);
    const evidenceUrls = findEvidenceUrls(texts);
    const hasVideoMarker = hasVideoVerificationMarker(texts);
    const missing = [];
    if (videoUrls.length === 0) {
      missing.push('a real runtime video URL (.mp4/.webm/.mov or <video src=...>)');
    }
    if (!hasVideoMarker) {
      missing.push('[video-self-verified]');
    }
    if (missing.length === 0) {
      const videoQuality = evaluateVideoQuality({
        videoUrls,
        texts,
        prNumber,
        videoProbe,
        allowZeroDiff: Boolean(newSurfaceReason),
      });
      if (!videoQuality.ok) {
        return {
          ok: false,
          skipped: false,
          uiFiles,
          interactiveUiFiles,
          videoUrls,
          hasVideoMarker: true,
          videoQuality,
          reason: `rejected invalid visual/video evidence (${videoQuality.issues.join('; ')}). Docs: ${DOC_POINTERS}. ${VIDEO_REMEDIATION}`,
        };
      }
      if (!newSurfaceReason && !hasPairedBeforeAfterEvidence({ texts, evidenceUrls, videoUrls })) {
        return {
          ok: false,
          skipped: false,
          uiFiles,
          interactiveUiFiles,
          videoUrls,
          hasVideoMarker: true,
          reason: `missing paired before/after or compare- evidence artifact (or [new-surface: <reason>]). Docs: ${DOC_POINTERS}. ${VIDEO_REMEDIATION}`,
        };
      }
      return {
        ok: true,
        skipped: false,
        uiFiles,
        interactiveUiFiles,
        videoUrls,
        hasVideoMarker: true,
        newSurfaceReason,
        reason: newSurfaceReason
          ? `interactive UI video URL and [video-self-verified] marker found (new-surface: ${newSurfaceReason})`
          : 'interactive UI paired before/after video URL and [video-self-verified] marker found',
      };
    }
    return {
      ok: false,
      skipped: false,
      uiFiles,
      interactiveUiFiles,
      videoUrls,
      hasVideoMarker,
      reason: `interactive apps/nsh UI files changed (${interactiveUiFiles.join(', ')}), missing ${missing.join(' and ')}. Docs: ${DOC_POINTERS}. ${VIDEO_REMEDIATION}`,
    };
  }

  const evidenceUrls = findEvidenceUrls(texts);
  const hasMarker = hasVerificationMarker(texts);
  const missing = [];
  if (evidenceUrls.length === 0) {
    missing.push(
      'at least one visual evidence URL (cairn-evidence, user-attachments/assets, or .png/.jpg/.webp/.mp4/.webm/.mov)',
    );
  }
  if (!hasMarker) {
    missing.push('a verification marker ([nsh-screenshot-verified] or [video-self-verified])');
  }

  if (missing.length === 0) {
    const videoUrls = findVideoUrls(texts);
    const quality = evaluateVideoQuality({
      videoUrls,
      texts,
      prNumber,
      videoProbe,
      allowZeroDiff: Boolean(newSurfaceReason),
    });
    if (!quality.ok) {
      return {
        ok: false,
        skipped: false,
        uiFiles,
        evidenceUrls,
        videoUrls,
        hasMarker: true,
        videoQuality: quality,
        reason: `rejected invalid visual/video evidence (${quality.issues.join('; ')}). Docs: ${DOC_POINTERS}. ${VISUAL_REMEDIATION}`,
      };
    }
    if (!newSurfaceReason && !hasPairedBeforeAfterEvidence({ texts, evidenceUrls, videoUrls })) {
      return {
        ok: false,
        skipped: false,
        uiFiles,
        evidenceUrls,
        hasMarker: true,
        reason: `missing paired before/after or compare- evidence artifact (or [new-surface: <reason>]). Docs: ${DOC_POINTERS}. ${VISUAL_REMEDIATION}`,
      };
    }
    return {
      ok: true,
      skipped: false,
      uiFiles,
      evidenceUrls,
      hasMarker: true,
      staticUiOnlyReason,
      newSurfaceReason,
      reason: staticUiOnlyReason
        ? `paired visual evidence URL and verification marker found (static-ui-only: ${staticUiOnlyReason})`
        : 'paired visual evidence URL and verification marker found',
    };
  }

  return {
    ok: false,
    skipped: false,
    uiFiles,
    evidenceUrls,
    hasMarker,
    reason: `apps/nsh UI files changed (${uiFiles.join(', ')}), missing ${missing.join(' and ')}. Docs: ${DOC_POINTERS}. ${VISUAL_REMEDIATION}`,
  };
}

function resolveDiffRange(rootDir, baseRef) {
  if (baseRef) return `${baseRef}...HEAD`;
  try {
    runGit(rootDir, ['rev-parse', '--verify', 'origin/main']);
    return 'origin/main...HEAD';
  } catch {
    return 'HEAD~1...HEAD';
  }
}

export function parseArgs(argv, env = process.env) {
  const prepushBase = (env.PREPUSH_BASE_SHA ?? '').trim();
  let rootDir = DEFAULT_ROOT;
  let baseRef = prepushBase.length > 0 && !ZERO_SHA_RE.test(prepushBase) ? prepushBase : null;
  let eventName = (env.GITHUB_EVENT_NAME ?? '').trim();
  let isDraft = (env.PR_DRAFT ?? '').trim().toLowerCase() === 'true';
  let prTitle = (env.PR_TITLE ?? '').trim();
  let prBody = env.PR_BODY ?? '';
  let prBodyFile = null;
  let prCommentsFile = null;
  let repo = (env.GITHUB_REPOSITORY ?? '').trim();
  let prNumber = (env.PR_NUMBER ?? '').trim();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      rootDir = resolve(argv[++i] ?? '');
    } else if (arg === '--base') {
      baseRef = argv[++i] ?? null;
    } else if (arg === '--event') {
      eventName = (argv[++i] ?? '').trim();
    } else if (arg === '--draft') {
      isDraft = true;
    } else if (arg === '--pr-title') {
      prTitle = (argv[++i] ?? '').trim();
    } else if (arg === '--pr-body') {
      prBody = argv[++i] ?? '';
    } else if (arg === '--pr-body-file') {
      prBodyFile = resolve(argv[++i] ?? '');
    } else if (arg === '--pr-comments-file') {
      prCommentsFile = resolve(argv[++i] ?? '');
    } else if (arg === '--repo') {
      repo = (argv[++i] ?? '').trim();
    } else if (arg === '--pr-number') {
      prNumber = (argv[++i] ?? '').trim();
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    rootDir,
    baseRef,
    eventName,
    isDraft,
    prTitle,
    prBody,
    prBodyFile,
    prCommentsFile,
    repo,
    prNumber,
  };
}

export function runNshVisualEvidenceGate({
  rootDir = DEFAULT_ROOT,
  baseRef = null,
  eventName = '',
  isDraft = false,
  prTitle = '',
  prBody = '',
  prBodyFile = null,
  prCommentsFile = null,
  repo = '',
  prNumber = '',
  videoProbe = null,
  fetchTexts = fetchPullRequestTexts,
  log = (msg) => console.log(msg),
  error = (msg) => console.error(msg),
} = {}) {
  if (eventName === 'merge_group') {
    log('[nsh-visual-evidence-gate] SKIP (merge_group event)');
    return { code: 0, ok: true, skipped: true };
  }
  if (isDraft) {
    log('[nsh-visual-evidence-gate] SKIP (draft pull request)');
    return { code: 0, ok: true, skipped: true };
  }

  const range = resolveDiffRange(rootDir, baseRef);
  let changedFiles = [];
  try {
    changedFiles = runGit(rootDir, ['diff', '--name-only', '-z', range])
      .split('\0')
      .filter(Boolean);
  } catch (err) {
    error(`[nsh-visual-evidence-gate] FAIL: unable to resolve git range ${range}: ${err.message}`);
    return { code: 2, ok: false };
  }

  const uiFiles = listChangedUiFiles(changedFiles);
  if (uiFiles.length === 0) {
    log(
      `[nsh-visual-evidence-gate] PASS (no apps/nsh UI files changed; files=${changedFiles.length})`,
    );
    return { code: 0, ok: true, uiFiles: [] };
  }

  let diffText = '';
  try {
    diffText = runGit(rootDir, ['diff', '-U0', '-M', range, '--', ...uiFiles]);
  } catch {
    diffText = '';
  }

  const changedNshTestFiles = changedFiles.filter((filePath) =>
    NSH_TEST_TSX_RE.test(filePath.replaceAll('\\', '/').replace(/^\.\//, '')),
  );
  let testDiffText = '';
  const testFilesContent = [];
  if (changedNshTestFiles.length > 0) {
    try {
      testDiffText = runGit(rootDir, ['diff', '-U0', '-M', range, '--', ...changedNshTestFiles]);
    } catch {
      testDiffText = '';
    }
    for (const relPath of changedNshTestFiles) {
      try {
        testFilesContent.push(readFileSync(resolve(rootDir, relPath), 'utf8'));
      } catch {
        // Deleted test file in diff.
      }
    }
  }

  let titleText = prTitle;
  let bodyText = prBodyFile ? readFileSync(prBodyFile, 'utf8') : prBody;
  let prComments = [];
  let commentsFetchError = null;
  if (prCommentsFile) {
    prComments = parseCommentsContent(readFileSync(prCommentsFile, 'utf8'));
  } else if (repo && prNumber) {
    try {
      const texts = fetchTexts({ repo, prNumber });
      if (typeof texts.title === 'string' && texts.title.length > 0) {
        titleText = texts.title;
      }
      bodyText = texts.body;
      prComments = texts.comments;
    } catch (err) {
      commentsFetchError = err;
    }
  }

  const result = evaluateVisualEvidence({
    changedFiles,
    diffText,
    testDiffText,
    testFilesContent,
    prNumber,
    prTitle: titleText,
    prBody: bodyText,
    prComments,
    eventName,
    isDraft,
    videoProbe,
  });

  if (result.ok) {
    log(`[nsh-visual-evidence-gate] PASS (${result.reason}; uiFiles=${uiFiles.length})`);
    return { code: 0, ok: true, result };
  }

  if (commentsFetchError) {
    error(
      `[nsh-visual-evidence-gate] WARN: failed to read the pull request via gh api: ${commentsFetchError.message}`,
    );
  }
  error(`[nsh-visual-evidence-gate] FAIL: ${result.reason}`);
  return { code: 1, ok: false, result };
}

const isEntrypoint =
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));

if (isEntrypoint) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const outcome = runNshVisualEvidenceGate(opts);
    process.exit(outcome.code);
  } catch (err) {
    console.error(`[nsh-visual-evidence-gate] ERROR: ${err.message}`);
    process.exit(2);
  }
}
