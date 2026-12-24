#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const CHANNEL_CONFIG = {
  canary: {
    labelEn: 'Canary',
    labelZh: '金丝雀版',
    cadenceEn: 'Published automatically on main changes',
    cadenceZh: '随主分支变更自动构建',
    maxHighlights: 3,
    maxPerCategory: 5,
  },
  preview: {
    labelEn: 'Preview',
    labelZh: '预览版',
    cadenceEn: 'Built every 6 hours from main',
    cadenceZh: '每 6 小时从主分支自动构建',
    maxHighlights: 4,
    maxPerCategory: 10,
  },
  stable: {
    labelEn: 'Stable',
    labelZh: '正式版',
    cadenceEn: 'Curated milestone release',
    cadenceZh: '阶段性正式发布',
    maxHighlights: 6,
    maxPerCategory: 20,
  },
};

function parseArgs(argv) {
  const args = {
    channel: 'preview',
    version: '',
    sha: '',
    baseSha: '',
    repo: process.env.GITHUB_REPOSITORY || 'cairn-workspace/cairn',
    prsJson: '',
    out: '',
    summaryOut: '',
    inAppOut: '',
    noAi: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--no-ai') {
      args.noAi = true;
      continue;
    }
    const v = argv[i + 1];
    if (v === undefined) continue;
    if (k === '--channel') args.channel = v;
    else if (k === '--version') args.version = v;
    else if (k === '--sha') args.sha = v;
    else if (k === '--base-sha') args.baseSha = v;
    else if (k === '--repo') args.repo = v;
    else if (k === '--prs-json') args.prsJson = v;
    else if (k === '--out') args.out = v;
    else if (k === '--summary-out') args.summaryOut = v;
    else if (k === '--in-app-out') args.inAppOut = v;
    else continue;
    i++;
  }
  if (!CHANNEL_CONFIG[args.channel]) {
    throw new Error(`Invalid --channel "${args.channel}". Expected canary, preview, or stable.`);
  }
  return args;
}

export function classifyPr(pr) {
  const title = String(pr.title || '').trim();
  const lower = title.toLowerCase();
  if (/^(chore|ci|test|refactor|style|build|perf\(ci\)|release)\b/.test(lower)) {
    return 'internal';
  }
  if (/^build\(deps/.test(lower) || lower.includes('dependabot')) {
    return 'internal';
  }
  if (/^feat\b/.test(lower)) return 'new';
  if (/^fix\b/.test(lower)) return 'fixed';
  if (/^perf\b/.test(lower) || /^docs\b/.test(lower)) return 'improved';
  return 'improved';
}

function cleanPrTitle(title) {
  return String(title || '')
    .replace(/^[a-z]+(\([^)]+\))?!?:\s*/i, '')
    .replace(/\s*\(#\d+\)\s*$/, '')
    .trim();
}

export function groupPrs(prs = []) {
  const buckets = { new: [], improved: [], fixed: [], internal: [] };
  for (const pr of prs) {
    const kind = classifyPr(pr);
    buckets[kind].push({
      number: pr.number,
      title: String(pr.title || '').trim(),
      cleanTitle: cleanPrTitle(pr.title),
    });
  }
  return buckets;
}

function firstLaunchSection(channel) {
  if (channel === 'canary') {
    return [
      '## Install / 安装',
      '- **macOS**: `curl -fsSL https://cairne.org/install.sh | sh`',
      '- **Windows**: `irm https://cairne.org/install.ps1 | iex`',
    ].join('\n');
  }
  return [
    '## Install / 安装',
    '- **macOS**: `curl -fsSL https://cairne.org/install.sh | sh`',
    '- **Homebrew**: `brew tap cairn-workspace/tap && HOMEBREW_CASK_OPTS="--no-quarantine" brew install --cask cairn`',
    '- **Windows**: `irm https://cairne.org/install.ps1 | iex`',
  ].join('\n');
}

function renderInternalBlock(internal) {
  if (!internal.length) return '';
  const rows = internal.map((p) => `- ${p.title}${p.number ? ` (#${p.number})` : ''}`).join('\n');
  return [
    `<details>`,
    `<summary>Internal & Maintenance / 内部与维护 (${internal.length})</summary>`,
    '',
    rows,
    '',
    `</details>`,
  ].join('\n');
}

function formatBulletList(items, limit) {
  const sliced = items.slice(0, limit);
  if (!sliced.length) return '';
  return sliced.map((p) => `- ${p.cleanTitle}${p.number ? ` (#${p.number})` : ''}`).join('\n');
}

export function renderFallbackNotes({ channel, version, sha, repo, prs }) {
  const cfg = CHANNEL_CONFIG[channel];
  const g = groupPrs(prs);
  const shortSha = sha ? sha.slice(0, 7) : '';
  const headerEn = `# Cairn ${cfg.labelEn} ${version}`;
  const metaLine = shortSha
    ? `> ${cfg.cadenceEn} · ${cfg.cadenceZh} · \`${shortSha}\``
    : `> ${cfg.cadenceEn} · ${cfg.cadenceZh}`;

  const parts = [headerEn, '', metaLine];

  if (channel === 'stable') {
    parts.push(
      '',
      `Cairn ${version} brings together verified improvements across the native desktop workspace, Coordinator runtime, and cross-platform installers.`,
      '',
      `Cairn ${version} 正式版汇总了近期原生桌面工作区、Coordinator 运行时及跨平台安装链路的稳定改进。`,
    );
  }

  const userTotal = g.new.length + g.improved.length + g.fixed.length;
  parts.push('', '## English');
  if (userTotal === 0) {
    parts.push('- Maintenance rebuild with no user-facing changes.');
  } else {
    if (g.new.length) parts.push('', '### New', formatBulletList(g.new, cfg.maxPerCategory));
    if (g.improved.length)
      parts.push('', '### Improved', formatBulletList(g.improved, cfg.maxPerCategory));
    if (g.fixed.length) parts.push('', '### Fixed', formatBulletList(g.fixed, cfg.maxPerCategory));
  }

  parts.push('', '## 中文说明');
  if (userTotal === 0) {
    parts.push('- 例行维护构建，无面向用户的行为变更。');
  } else {
    if (g.new.length) parts.push('', '### 新增', formatBulletList(g.new, cfg.maxPerCategory));
    if (g.improved.length)
      parts.push('', '### 优化', formatBulletList(g.improved, cfg.maxPerCategory));
    if (g.fixed.length) parts.push('', '### 修复', formatBulletList(g.fixed, cfg.maxPerCategory));
  }

  const internalBlock = renderInternalBlock(g.internal);
  if (internalBlock) parts.push('', internalBlock);

  parts.push('', firstLaunchSection(channel));
  if (repo) {
    parts.push('', `Full history: https://github.com/${repo}/commits/${sha || 'main'}`);
  }

  const summary = `Cairn ${cfg.labelEn} (${cfg.labelZh}) ${version}: ${userTotal} user-facing update(s), ${g.internal.length} internal change(s).`;
  return { markdown: `${parts.join('\n').trim()}\n`, summary };
}

export async function generateWithAi({
  channel,
  version,
  sha,
  repo,
  prs,
  fetchImpl = fetch,
  token,
  model,
}) {
  const cfg = CHANNEL_CONFIG[channel];
  const g = groupPrs(prs);
  const userPrs = [...g.new, ...g.improved, ...g.fixed];
  if (!token || userPrs.length === 0) return null;

  const endpoint = process.env.RELEASE_NOTES_AI_URL || 'https://api.openai.com/v1/chat/completions';
  const modelId = model || process.env.RELEASE_NOTES_AI_MODEL || 'gpt-4.1-mini';
  const systemPrompt = [
    'You write Raycast-style bilingual (English and Simplified Chinese) GitHub Release Notes for Cairn, a native desktop workspace for coding agents.',
    'Rules:',
    '- Be concrete, concise, and user-value oriented. Never invent features not present in the PR list.',
    '- Keep PR numbers like (#6581) on each bullet.',
    '- Structure clearly with ## English (### Highlights if stable/preview, ### New, ### Improved, ### Fixed) and ## 中文说明 (### 亮点 if stable/preview, ### 新增, ### 优化, ### 修复).',
    '- Omit empty sections. Do NOT list internal chore/ci/test/refactor PRs (the caller appends them collapsed).',
    channel === 'canary'
      ? '- Canary channel: keep it tight and scannable (rolling delta, 1 short sentence per bullet).'
      : channel === 'preview'
        ? '- Preview channel: write a crisp 6-hour rolling summary highlighting what users can try right now.'
        : '- Stable channel: include a 2-sentence overview paragraph in English and Chinese at the top.',
  ].join('\n');

  const userPrompt = [
    `Channel: ${channel} (${cfg.labelEn} / ${cfg.labelZh})`,
    `Version: ${version}`,
    `Commit: ${sha ? sha.slice(0, 7) : 'unknown'}`,
    `Repo: ${repo}`,
    'User-facing PRs:',
    ...userPrs.map((p) => `- #${p.number}: ${p.title}`),
  ].join('\n');

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: modelId,
      temperature: 0.2,
      max_tokens: 1400,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
  });
  if (!res.ok) {
    throw new Error(`AI release notes API returned HTTP ${res.status}`);
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content?.trim();
  if (!content?.includes('## English') || !content.includes('## 中文')) {
    throw new Error('AI release notes response missing required bilingual sections');
  }

  const header = [
    `# Cairn ${cfg.labelEn} ${version}`,
    '',
    `> ${cfg.cadenceEn} · ${cfg.cadenceZh}${sha ? ` · \`${sha.slice(0, 7)}\`` : ''}`,
    '',
  ].join('\n');
  const internalBlock = renderInternalBlock(g.internal);
  const tail = [
    internalBlock ? `\n${internalBlock}` : '',
    '',
    firstLaunchSection(channel),
    repo ? `\nFull history: https://github.com/${repo}/commits/${sha || 'main'}` : '',
  ]
    .join('\n')
    .trim();

  const summary = `Cairn ${cfg.labelEn} (${cfg.labelZh}) ${version}: ${userPrs.length} user-facing update(s), ${g.internal.length} internal change(s).`;
  return { markdown: `${header}${content}\n\n${tail}\n`, summary };
}

function loadPrsFromGitHub({ repo, limit = 25 }) {
  try {
    const raw = execFileSync(
      'gh',
      [
        'pr',
        'list',
        '--repo',
        repo,
        '--state',
        'merged',
        '--limit',
        String(limit),
        '--json',
        'number,title,mergedAt,labels',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

export function extractInAppNotes(markdown) {
  return String(markdown || '')
    .replace(/<details[\s\S]*?<\/details>/gi, '')
    .replace(/^\s*##\s*(?:Install|First Launch)[\s\S]*$/gim, '')
    .replace(/^\s*Full history:.*$/gim, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function generateReleaseNotes(options) {
  const { channel, version, sha, repo, prs = [], noAi = false, fetchImpl = fetch, token } = options;
  const aiToken = noAi ? '' : (token ?? process.env.RELEASE_NOTES_API_KEY ?? '');
  if (aiToken) {
    try {
      const aiResult = await generateWithAi({
        channel,
        version,
        sha,
        repo,
        prs,
        fetchImpl,
        token: aiToken,
      });
      if (aiResult) {
        return { ...aiResult, inApp: extractInAppNotes(aiResult.markdown), mode: 'ai' };
      }
    } catch (err) {
      console.warn(
        `[generate-release-notes] AI unavailable, using deterministic fallback: ${err.message}`,
      );
    }
  }
  const fallback = renderFallbackNotes({ channel, version, sha, repo, prs });
  return { ...fallback, inApp: extractInAppNotes(fallback.markdown), mode: 'fallback' };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const prs = args.prsJson
    ? JSON.parse(fs.readFileSync(path.resolve(args.prsJson), 'utf8'))
    : loadPrsFromGitHub({ repo: args.repo });
  const result = await generateReleaseNotes({ ...args, prs });
  if (args.out) {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
    fs.writeFileSync(path.resolve(args.out), result.markdown);
  } else {
    process.stdout.write(result.markdown);
  }
  if (args.summaryOut) {
    fs.mkdirSync(path.dirname(path.resolve(args.summaryOut)), { recursive: true });
    fs.writeFileSync(path.resolve(args.summaryOut), `${result.summary}\n`);
  }
  if (args.inAppOut) {
    fs.mkdirSync(path.dirname(path.resolve(args.inAppOut)), { recursive: true });
    fs.writeFileSync(path.resolve(args.inAppOut), `${result.inApp}\n`);
  }
  console.error(
    `[generate-release-notes] channel=${args.channel} mode=${result.mode} prs=${prs.length}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
