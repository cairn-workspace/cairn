import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  classifyPr,
  extractInAppNotes,
  generateReleaseNotes,
  renderFallbackNotes,
} from './generate-release-notes.mjs';

const SAMPLE_PRS = [
  { number: 6581, title: 'feat(install): ship cairne.org/install.sh and Homebrew Cask template' },
  {
    number: 6577,
    title: 'fix(conversation): interrupt and queue reach the server from an open conversation',
  },
  { number: 6572, title: 'feat(nsh): add smooth update progress, entrance motion, and retry UX' },
  { number: 6568, title: 'chore(verify): verification scripts run without the web app (#6047)' },
  { number: 6564, title: 'chore(release): prune rolling nsh release assets (#6064)' },
  { number: 6550, title: 'build(deps): bump production-dependencies group' },
];

describe('generate-release-notes', () => {
  it('separates user-facing PRs from internal maintenance PRs', () => {
    assert.equal(classifyPr(SAMPLE_PRS[0]), 'new');
    assert.equal(classifyPr(SAMPLE_PRS[1]), 'fixed');
    assert.equal(classifyPr(SAMPLE_PRS[3]), 'internal');
    assert.equal(classifyPr(SAMPLE_PRS[5]), 'internal');
  });

  it('produces bilingual Raycast-style fallback notes with collapsed internal PRs', () => {
    const out = renderFallbackNotes({
      channel: 'preview',
      version: '0.1.9268',
      sha: 'c90e5e3001aa6db0',
      repo: 'cairn-workspace/cairn',
      prs: SAMPLE_PRS,
    });
    assert.match(out.markdown, /## English/);
    assert.match(out.markdown, /## 中文说明/);
    assert.match(out.markdown, /### New/);
    assert.match(out.markdown, /### Fixed/);
    assert.match(
      out.markdown,
      /<details>\n<summary>Internal & Maintenance \/ 内部与维护 \(3\)<\/summary>/,
    );
    assert.match(out.markdown, /\*\*macOS\*\*/);
    assert.match(out.markdown, /\*\*Homebrew\*\*/);
    assert.match(out.markdown, /\*\*Windows\*\*/);
    assert.doesNotMatch(out.markdown, /Fastest|最快|Gatekeeper|auto-sync/i);
  });

  it('extracts clean bilingual in-app notes without internal details or install blocks', () => {
    const out = renderFallbackNotes({
      channel: 'canary',
      version: '0.1.9295',
      sha: 'abcdef1234567890',
      repo: 'cairn-workspace/cairn',
      prs: SAMPLE_PRS,
    });
    const inApp = extractInAppNotes(out.markdown);
    assert.match(inApp, /## English/);
    assert.match(inApp, /## 中文说明/);
    assert.match(inApp, /### New/);
    assert.match(inApp, /### Fixed/);
    assert.doesNotMatch(inApp, /<details>/);
    assert.doesNotMatch(inApp, /## Install/);
    assert.doesNotMatch(inApp, /Full history:/);
  });

  it('distinguishes canary, preview, and stable channel intros', () => {
    const canary = renderFallbackNotes({
      channel: 'canary',
      version: '0.1.1',
      sha: 'abcdef1',
      repo: 'cairn-workspace/cairn',
      prs: SAMPLE_PRS,
    });
    const stable = renderFallbackNotes({
      channel: 'stable',
      version: '1.0.0',
      sha: 'abcdef1',
      repo: 'cairn-workspace/cairn',
      prs: SAMPLE_PRS,
    });
    assert.match(canary.markdown, /Cairn Canary 0\.1\.1/);
    assert.match(stable.markdown, /Cairn Stable 1\.0\.0/);
    assert.match(stable.markdown, /正式版汇总/);
  });

  it('uses AI-generated bilingual notes when API succeeds and collapses internal PRs', async () => {
    let called = false;
    const fakeFetch = async () => {
      called = true;
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content:
                  '## English\n### New\n- One-line install via `cairne.org/install.sh` (#6581)\n\n## 中文说明\n### 新增\n- 支持通过 `cairne.org/install.sh` 一行安装 (#6581)',
              },
            },
          ],
        }),
      };
    };
    const res = await generateReleaseNotes({
      channel: 'preview',
      version: '0.1.9268',
      sha: 'c90e5e3001aa6db0',
      repo: 'cairn-workspace/cairn',
      prs: SAMPLE_PRS,
      token: 'fake-token',
      fetchImpl: fakeFetch,
    });
    assert.equal(called, true);
    assert.equal(res.mode, 'ai');
    assert.match(res.markdown, /One-line install via/);
    assert.match(res.markdown, /Internal & Maintenance \/ 内部与维护 \(3\)/);
  });

  it('falls back cleanly when AI API fails or returns invalid output', async () => {
    const failingFetch = async () => ({ ok: false, status: 503 });
    const res = await generateReleaseNotes({
      channel: 'preview',
      version: '0.1.9268',
      sha: 'c90e5e3001aa6db0',
      repo: 'cairn-workspace/cairn',
      prs: SAMPLE_PRS,
      token: 'fake-token',
      fetchImpl: failingFetch,
    });
    assert.equal(res.mode, 'fallback');
    assert.match(res.markdown, /## English/);
    assert.match(res.markdown, /## 中文说明/);
  });
});
