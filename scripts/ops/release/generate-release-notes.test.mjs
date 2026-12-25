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

  it('produces English-only Raycast-style fallback notes with collapsed internal PRs', () => {
    const out = renderFallbackNotes({
      channel: 'preview',
      version: '0.1.9268',
      sha: 'c90e5e3001aa6db0',
      repo: 'cairn-workspace/cairn',
      prs: SAMPLE_PRS,
    });
    assert.match(out.markdown, /## What's New/);
    assert.match(out.markdown, /### New/);
    assert.match(out.markdown, /### Fixed/);
    const hits6581 = out.markdown.match(/#6581/g) || [];
    assert.equal(hits6581.length, 1);
    assert.match(out.markdown, /<details>\n<summary>Internal & Maintenance \(3\)<\/summary>/);
    assert.match(out.markdown, /\*\*macOS\*\*/);
    assert.match(out.markdown, /\*\*Homebrew\*\*/);
    assert.match(out.markdown, /\*\*Windows\*\*/);
    assert.doesNotMatch(out.markdown, /[\u4e00-\u9fff]/);
    assert.doesNotMatch(out.markdown, /Fastest|Gatekeeper|auto-sync/i);
  });

  it('extracts clean in-app notes without internal details or install blocks', () => {
    const out = renderFallbackNotes({
      channel: 'canary',
      version: '0.1.9295',
      sha: 'abcdef1234567890',
      repo: 'cairn-workspace/cairn',
      prs: SAMPLE_PRS,
    });
    const inApp = extractInAppNotes(out.markdown);
    assert.match(inApp, /## What's New/);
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
    assert.match(stable.markdown, /brings together verified improvements/);
  });

  it('uses AI-generated English notes when API succeeds and collapses internal PRs', async () => {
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
                  "## What's New\n### New\n- One-line install via `cairne.org/install.sh` (#6581)",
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
    assert.match(res.markdown, /Internal & Maintenance \(3\)/);
    assert.doesNotMatch(res.markdown, /[\u4e00-\u9fff]/);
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
    assert.match(res.markdown, /## What's New/);
    assert.doesNotMatch(res.markdown, /[\u4e00-\u9fff]/);
  });
});
