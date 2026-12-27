import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  classifyPr,
  extractInAppNotes,
  generateReleaseNotes,
  parseBilingualAiContent,
  patchManifestNotesZh,
  prsInBuild,
  renderFallbackNotes,
  signNshUpdaterManifest,
  verifyNshUpdaterManifest,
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
      channel: 'stable',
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

  it('distinguishes Canary and Stable channel intros', () => {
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
      channel: 'stable',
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
      channel: 'stable',
      version: '0.1.9268',
      sha: 'c90e5e3001aa6db0',
      repo: 'cairn-workspace/cairn',
      prs: SAMPLE_PRS,
      token: 'fake-token',
      fetchImpl: failingFetch,
    });
    assert.equal(res.mode, 'fallback');
    assert.match(res.markdown, /## What's New/);
    assert.equal(res.notesZh, null);
    assert.doesNotMatch(res.markdown, /[\u4e00-\u9fff]/);
  });

  it('generates both English notes and Simplified Chinese notesZh in a single AI call', async () => {
    let callCount = 0;
    const fakeFetch = async () => {
      callCount += 1;
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  notes:
                    "## What's New\n### New\n- One-line install via `cairne.org/install.sh` (#6581)\n### Fixed\n- Interrupt and queue reach the server from an open conversation (#6577)",
                  notesZh:
                    "## What's New\n### New\n- 新增 `cairne.org/install.sh` 一键安装脚本 (#6581)\n### Fixed\n- 修复打开会话时中断与排队请求未送达服务端的问题 (#6577)",
                }),
              },
            },
          ],
        }),
      };
    };
    const res = await generateReleaseNotes({
      channel: 'stable',
      version: '0.1.9430',
      sha: 'c90e5e3001aa6db0',
      repo: 'cairn-workspace/cairn',
      prs: SAMPLE_PRS,
      token: 'fake-token',
      fetchImpl: fakeFetch,
    });
    assert.equal(callCount, 1);
    assert.equal(res.mode, 'ai');
    assert.match(
      res.notes,
      /<summary><b>简体中文<\/b><\/summary>[\s\S]*一键安装脚本[\s\S]*One-line install via/,
    );
    assert.match(res.notes, /### 新功能\n[\s\S]*### 修复\n/);
    assert.match(res.inApp, /One-line install via/);
    assert.doesNotMatch(res.inApp, /[\u4e00-\u9fff]/);
    assert.ok(res.notesZh);
    assert.match(res.notesZh, /一键安装脚本 \(#6581\)/);
    assert.match(res.notesZh, /### New/);
    assert.match(res.notesZh, /### Fixed/);
    assert.doesNotMatch(res.notesZh, /<details>/);
    assert.doesNotMatch(res.notesZh, /## Install/);
  });

  it('lists what this build adds to the published one, and nothing merged after it', () => {
    const published = 'a'.repeat(40);
    const sha = 'b'.repeat(40);
    const asked = [];
    const gh = (args) => {
      const url = args.find((arg) => arg.startsWith('repos/')) ?? '';
      asked.push(url);
      if (url.includes('/compare/')) {
        return '["feat(nsh): first (#1)\\n\\nbody (#9)"]\n["chore: no number","fix(nsh): second (#2)"]\n';
      }
      return JSON.stringify({ body: `Full history: https://github.com/o/r/commits/${published}` });
    };
    assert.deepEqual(
      prsInBuild({ repo: 'o/r', channel: 'stable', sha, gh }).map(({ number }) => number),
      [2, 1],
    );
    assert.ok(asked.some((url) => url.includes(`compare/${published}...${sha}`)));
  });

  it('parses fenced JSON or legacy markdown from AI responses safely', () => {
    const fenced = parseBilingualAiContent(
      '```json\n{"notes":"## What\'s New\\n### New\\n- Fast launch (#1)","notesZh":"## What\'s New\\n### New\\n- 秒开启动 (#1)"}\n```',
    );
    assert.match(fenced.notes, /Fast launch/);
    assert.match(fenced.notesZh, /秒开启动/);

    const legacy = parseBilingualAiContent("## What's New\n### Fixed\n- Legacy English only (#2)");
    assert.match(legacy.notes, /Legacy English only/);
    assert.equal(legacy.notesZh, null);
  });

  it('patches optional notesZh into latest.json and re-signs latest.json.sig with Ed25519 context', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bilingual-manifest-'));
    try {
      const seed = crypto.randomBytes(32);
      const pkcs8Prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
      const privKey = crypto.createPrivateKey({
        key: Buffer.concat([pkcs8Prefix, seed]),
        format: 'der',
        type: 'pkcs8',
      });
      const pubDer = crypto.createPublicKey(privKey).export({ format: 'der', type: 'spki' });
      const publicKeyBase64 = pubDer.subarray(pubDer.length - 32).toString('base64');
      const secretKeyBase64 = seed.toString('base64');

      const manifestPath = path.join(tmpDir, 'latest.json');
      const sigPath = path.join(tmpDir, 'latest.json.sig');
      const keyPath = path.join(tmpDir, 'release.secret');
      const notesZhPath = path.join(tmpDir, 'notes.zh-CN.md');

      const baseManifest = {
        id: 'dev.cairn.nsh',
        version: '0.1.9430',
        notes:
          "# Cairn Preview 0.1.9430\n\n## What's New\n\n### New\n- Bilingual changelog (#6886)\n",
        platforms: {
          'macos-aarch64': {
            url: 'https://example.com/Cairn-0.1.9430-macos-aarch64.tar.gz',
            sha256: 'abc123',
            size: 100,
          },
        },
      };
      const baseBytes = Buffer.from(`${JSON.stringify(baseManifest, null, 2)}\n`, 'utf8');
      fs.writeFileSync(manifestPath, baseBytes);
      fs.writeFileSync(sigPath, `${signNshUpdaterManifest(secretKeyBase64, baseBytes)}\n`);
      fs.writeFileSync(keyPath, `${secretKeyBase64}\n`);
      fs.writeFileSync(
        notesZhPath,
        "# Cairn Preview 0.1.9430\n\n## What's New\n\n### New\n- 双语更新日志 (#6886)\n",
      );

      const patched = patchManifestNotesZh({
        manifestPath,
        notesZhPath,
        keyPath,
      });
      assert.equal(patched.updated, true);

      const updatedRaw = fs.readFileSync(manifestPath);
      const updatedSig = fs.readFileSync(sigPath, 'utf8');
      const parsed = JSON.parse(updatedRaw.toString('utf8'));
      assert.match(parsed.notes, /Bilingual changelog/);
      assert.match(parsed.notesZh, /双语更新日志/);
      assert.equal(verifyNshUpdaterManifest(publicKeyBase64, updatedRaw, updatedSig), true);

      const untouchedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bilingual-manifest-empty-'));
      const untouchedManifest = path.join(untouchedDir, 'latest.json');
      fs.writeFileSync(untouchedManifest, baseBytes);
      const skipped = patchManifestNotesZh({
        manifestPath: untouchedManifest,
        notesZhPath: path.join(untouchedDir, 'missing.md'),
        keyPath,
      });
      assert.equal(skipped.updated, false);
      assert.equal('notesZh' in JSON.parse(fs.readFileSync(untouchedManifest, 'utf8')), false);
      fs.rmSync(untouchedDir, { recursive: true, force: true });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
