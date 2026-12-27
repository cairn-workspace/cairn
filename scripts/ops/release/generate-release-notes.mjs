#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fetchNshPublishedSha } from './nsh-preview-decide.mjs';

const NSH_MANIFEST_CONTEXT = Buffer.from('nsh-updater-manifest\0', 'utf8');
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const CHANNEL_CONFIG = {
  canary: {
    label: 'Canary',
    cadence: 'Published automatically on main changes',
    maxHighlights: 3,
    maxPerCategory: 5,
  },
  stable: {
    label: 'Stable',
    cadence: 'Built once a day from main, after a day on Canary',
    maxHighlights: 4,
    maxPerCategory: 20,
  },
};

function parseArgs(argv) {
  const args = {
    channel: 'stable',
    version: '',
    sha: '',
    repo: process.env.GITHUB_REPOSITORY || 'cairn-workspace/cairn',
    prsJson: '',
    out: '',
    outZh: '',
    summaryOut: '',
    inAppOut: '',
    patchManifest: [],
    notesZhFile: '',
    keyFile: '',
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
    else if (k === '--repo') args.repo = v;
    else if (k === '--prs-json') args.prsJson = v;
    else if (k === '--out') args.out = v;
    else if (k === '--out-zh') args.outZh = v;
    else if (k === '--summary-out') args.summaryOut = v;
    else if (k === '--in-app-out') args.inAppOut = v;
    else if (k === '--patch-manifest') args.patchManifest.push(v);
    else if (k === '--notes-zh-file') args.notesZhFile = v;
    else if (k === '--key') args.keyFile = v;
    else continue;
    i++;
  }
  if (!CHANNEL_CONFIG[args.channel]) {
    throw new Error(`Invalid --channel "${args.channel}". Expected canary or stable.`);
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
      '## Install',
      '- **macOS**: `curl -fsSL https://cairne.org/install.sh | sh`',
      '- **Windows**: `irm https://cairne.org/install.ps1 | iex`',
    ].join('\n');
  }
  return [
    '## Install',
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
    `<summary>Internal & Maintenance (${internal.length})</summary>`,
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
  const header = `# Cairn ${cfg.label} ${version}`;
  const metaLine = shortSha ? `> ${cfg.cadence} · \`${shortSha}\`` : `> ${cfg.cadence}`;

  const parts = [header, '', metaLine];

  if (channel === 'stable') {
    parts.push(
      '',
      `Cairn ${version} brings together verified improvements across the native desktop workspace, Coordinator runtime, and cross-platform installers.`,
    );
  }

  const userTotal = g.new.length + g.improved.length + g.fixed.length;
  parts.push('', "## What's New");
  if (userTotal === 0) {
    parts.push('- Maintenance rebuild with no user-facing changes.');
  } else {
    if (g.new.length) parts.push('', '### New', formatBulletList(g.new, cfg.maxPerCategory));
    if (g.improved.length)
      parts.push('', '### Improved', formatBulletList(g.improved, cfg.maxPerCategory));
    if (g.fixed.length) parts.push('', '### Fixed', formatBulletList(g.fixed, cfg.maxPerCategory));
  }

  const internalBlock = renderInternalBlock(g.internal);
  if (internalBlock) parts.push('', internalBlock);

  parts.push('', firstLaunchSection(channel));
  if (repo) {
    parts.push('', `Full history: https://github.com/${repo}/commits/${sha || 'main'}`);
  }

  const markdown = `${parts.join('\n').trim()}\n`;
  const summary = `Cairn ${cfg.label} ${version}: ${userTotal} user-facing update(s), ${g.internal.length} internal change(s).`;
  return { markdown, notes: markdown, notesZh: null, summary };
}

function hasValidSections(text) {
  return typeof text === 'string' && (text.includes("## What's New") || text.includes('### '));
}

export function parseBilingualAiContent(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    throw new Error('AI release notes response is empty');
  }
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  if (unfenced.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(unfenced);
    } catch (err) {
      throw new Error(`AI release notes JSON parse failed: ${err.message}`);
    }
    const en = typeof parsed?.notes === 'string' ? parsed.notes.trim() : '';
    const zh = typeof parsed?.notesZh === 'string' ? parsed.notesZh.trim() : '';
    if (!hasValidSections(en)) {
      throw new Error('AI release notes JSON missing required English release sections');
    }
    return {
      notes: en,
      notesZh: hasValidSections(zh) ? zh : null,
    };
  }

  if (!hasValidSections(trimmed)) {
    throw new Error('AI release notes response missing required release sections');
  }
  return { notes: trimmed, notesZh: null };
}

const CHINESE_HEADINGS = {
  "What's New": '更新内容',
  Highlights: '亮点',
  New: '新功能',
  Improved: '改进',
  Fixed: '修复',
};

const chineseHeadings = (markdown) =>
  markdown.replace(/^(#{2,3}) (.+?)\s*$/gm, (line, marks, title) =>
    CHINESE_HEADINGS[title] ? `${marks} ${CHINESE_HEADINGS[title]}` : line,
  );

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

  const endpoint = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
  const modelId = model || 'gemini-3.5-flash';
  const systemPrompt = [
    'You write Raycast-style bilingual Release Notes (English and Simplified Chinese) for Cairn, a native desktop workspace for coding agents.',
    'Return strictly a JSON object with two string fields: {"notes": "<English Markdown>", "notesZh": "<Simplified Chinese Markdown>"}.',
    'Rules for both "notes" and "notesZh":',
    '- Be concrete, concise, and user-value oriented. Never invent features not present in the PR list.',
    '- Write for people who use the app, not for its developers. Leave out a change they would not notice, and merge changes that belong together into one bullet.',
    '- Keep PR numbers like (#6581) on each bullet.',
    "- Structure clearly with ## What's New and identical Raycast-style section headings (### Highlights if stable, ### New, ### Improved, ### Fixed).",
    '- In "notes": write 100% pure English with zero Chinese characters.',
    '- In "notesZh": write natural, idiomatic Simplified Chinese bullets while keeping section headings (### New, ### Improved, ### Fixed) and technical identifiers accurate.',
    '- Omit empty sections. Do NOT list internal chore/ci/test/refactor PRs (the caller appends them collapsed).',
    channel === 'canary'
      ? '- Canary channel: keep it tight and scannable (rolling delta, 1 short sentence per bullet).'
      : '- Stable channel: summarize the day for people who use the app, with a 2-sentence overview paragraph at the top.',
  ].join('\n');

  const userPrompt = [
    `Channel: ${channel} (${cfg.label})`,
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
      max_tokens: 16000,
      response_format: { type: 'json_object' },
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
  const rawContent = data?.choices?.[0]?.message?.content?.trim();
  const parsed = parseBilingualAiContent(rawContent);

  const header = [
    `# Cairn ${cfg.label} ${version}`,
    '',
    `> ${cfg.cadence}${sha ? ` · \`${sha.slice(0, 7)}\`` : ''}`,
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

  const chinese = parsed.notesZh
    ? `<details>\n<summary><b>简体中文</b></summary>\n\n${chineseHeadings(parsed.notesZh)}\n\n</details>\n\n`
    : '';
  const markdown = `${header}${chinese}${parsed.notes}\n\n${tail}\n`;
  const notesZh = parsed.notesZh ? `${header}${extractInAppNotes(parsed.notesZh)}\n` : null;
  const summary = `Cairn ${cfg.label} ${version}: ${userPrs.length} user-facing update(s), ${g.internal.length} internal change(s).`;
  return { markdown, notes: markdown, notesZh, summary };
}

export function prsFromCommits(messages) {
  return messages.flatMap((message) => {
    const title = String(message).split('\n', 1)[0].trim();
    const number = /\(#(\d+)\)$/.exec(title)?.[1];
    return number ? [{ number: Number(number), title }] : [];
  });
}

export function prsInBuild({ repo, channel, sha, gh }) {
  const published = fetchNshPublishedSha({ repo, channel, gh });
  const pick = '[.[] | .commit.message]';
  if (!published) {
    return prsFromCommits(
      JSON.parse(gh(['api', `repos/${repo}/commits?sha=${sha}&per_page=25`, '--jq', pick])),
    );
  }
  const pages = gh([
    'api',
    '--paginate',
    `repos/${repo}/compare/${published}...${sha}?per_page=100`,
    '--jq',
    '[.commits[] | .commit.message]',
  ]);
  const messages = pages
    .split('\n')
    .filter(Boolean)
    .flatMap((page) => JSON.parse(page));
  return prsFromCommits(messages.reverse());
}

const runGh = (args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });

export function extractInAppNotes(markdown) {
  return String(markdown || '')
    .replace(/<details[\s\S]*?<\/details>/gi, '')
    .replace(/^\s*##\s*(?:Install|First Launch)[\s\S]*$/gim, '')
    .replace(/^\s*Full history:.*$/gim, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeBase64Key32(raw, label) {
  const buf = Buffer.from(String(raw || '').trim(), 'base64');
  if (buf.length !== 32) {
    throw new Error(`${label}: expected 32 bytes of base64, got ${buf.length}`);
  }
  return buf;
}

export function signNshUpdaterManifest(secretKeyBase64, manifestBytes) {
  const seed = decodeBase64Key32(secretKeyBase64, 'secret key');
  const privKey = crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const payload = Buffer.isBuffer(manifestBytes)
    ? manifestBytes
    : Buffer.from(String(manifestBytes), 'utf8');
  const framed = Buffer.concat([NSH_MANIFEST_CONTEXT, payload]);
  return crypto.sign(null, framed, privKey).toString('base64');
}

export function verifyNshUpdaterManifest(publicKeyBase64, manifestBytes, signatureBase64) {
  const pubBytes = decodeBase64Key32(publicKeyBase64, 'publicKey');
  const pubKey = crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, pubBytes]),
    format: 'der',
    type: 'spki',
  });
  const payload = Buffer.isBuffer(manifestBytes)
    ? manifestBytes
    : Buffer.from(String(manifestBytes), 'utf8');
  const sigBytes = Buffer.from(String(signatureBase64 || '').trim(), 'base64');
  const framed = Buffer.concat([NSH_MANIFEST_CONTEXT, payload]);
  return crypto.verify(null, framed, pubKey, sigBytes);
}

export function patchManifestNotesZh({ manifestPath, notesZhPath, notesZh, keyPath, secretKey }) {
  const resolvedManifest = path.resolve(manifestPath);
  if (!fs.existsSync(resolvedManifest)) {
    throw new Error(`Manifest file not found: ${resolvedManifest}`);
  }
  let zhText = typeof notesZh === 'string' ? notesZh.trim() : '';
  if (!zhText && notesZhPath && fs.existsSync(path.resolve(notesZhPath))) {
    zhText = fs.readFileSync(path.resolve(notesZhPath), 'utf8').trim();
  }
  if (!zhText) {
    return { updated: false, manifestPath: resolvedManifest };
  }

  const existing = JSON.parse(fs.readFileSync(resolvedManifest, 'utf8'));
  const ordered = {};
  let inserted = false;
  for (const [k, v] of Object.entries(existing)) {
    if (k === 'notesZh') continue;
    ordered[k] = v;
    if (k === 'notes') {
      ordered.notesZh = `${zhText}\n`;
      inserted = true;
    }
  }
  if (!inserted) {
    ordered.notesZh = `${zhText}\n`;
  }

  const nextBytes = Buffer.from(`${JSON.stringify(ordered, null, 2)}\n`, 'utf8');
  fs.writeFileSync(resolvedManifest, nextBytes);

  const resolvedKey =
    secretKey || (keyPath ? fs.readFileSync(path.resolve(keyPath), 'utf8').trim() : '');
  const sigPath = `${resolvedManifest}.sig`;
  if (resolvedKey) {
    const sig = signNshUpdaterManifest(resolvedKey, nextBytes);
    fs.writeFileSync(sigPath, `${sig}\n`);
  }
  return { updated: true, manifestPath: resolvedManifest, sigPath };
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
        return {
          ...aiResult,
          inApp: extractInAppNotes(aiResult.markdown),
          inAppZh: aiResult.notesZh ? extractInAppNotes(aiResult.notesZh) : null,
          mode: 'ai',
        };
      }
    } catch (err) {
      console.warn(
        `[generate-release-notes] AI unavailable, using deterministic fallback: ${err.message}`,
      );
    }
  }
  const fallback = renderFallbackNotes({ channel, version, sha, repo, prs });
  return {
    ...fallback,
    inApp: extractInAppNotes(fallback.markdown),
    inAppZh: null,
    mode: 'fallback',
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.patchManifest.length > 0) {
    for (const target of args.patchManifest) {
      const res = patchManifestNotesZh({
        manifestPath: target,
        notesZhPath: args.notesZhFile,
        keyPath: args.keyFile,
      });
      console.error(
        `[generate-release-notes] patch-manifest=${res.manifestPath} updated=${res.updated}`,
      );
    }
    return;
  }

  const prs = args.prsJson
    ? JSON.parse(fs.readFileSync(path.resolve(args.prsJson), 'utf8'))
    : prsInBuild({ repo: args.repo, channel: args.channel, sha: args.sha, gh: runGh });
  const result = await generateReleaseNotes({ ...args, prs });
  if (args.out) {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
    fs.writeFileSync(path.resolve(args.out), result.markdown);
  } else {
    process.stdout.write(result.markdown);
  }
  if (args.outZh && result.notesZh) {
    fs.mkdirSync(path.dirname(path.resolve(args.outZh)), { recursive: true });
    fs.writeFileSync(path.resolve(args.outZh), result.notesZh);
  }
  if (args.summaryOut) {
    fs.mkdirSync(path.dirname(path.resolve(args.summaryOut)), { recursive: true });
    fs.writeFileSync(path.resolve(args.summaryOut), `${result.summary}\n`);
  }
  if (args.inAppOut) {
    fs.mkdirSync(path.dirname(path.resolve(args.inAppOut)), { recursive: true });
    fs.writeFileSync(path.resolve(args.inAppOut), `${result.inApp}\n`);
  }
  if (!result.notesZh) {
    console.log('::warning title=Release notes::This build has no Chinese release notes');
  }
  console.error(
    `[generate-release-notes] channel=${args.channel} mode=${result.mode} prs=${prs.length} notesZh=${Boolean(result.notesZh)}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
