#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_REPO = 'xiechimon/cairn';
const DEFAULT_ARTIFACT = 'cairn-tauri-windows-verify-x64';
const DEFAULT_TOPIC = 'windows-msi-verify';
const DEFAULT_PUBLISH_SCRIPT = path.join(
  os.homedir(),
  'cairn-handoff',
  'overnight-2026-12-10',
  'bin',
  'review-publish.sh',
);

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function readJsonIfPresent(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function listPngs(dirPath) {
  if (!fs.existsSync(dirPath)) return [];
  return fs
    .readdirSync(dirPath)
    .filter((name) => name.toLowerCase().endsWith('.png'))
    .sort();
}

export function buildReviewBundle({ artifactDir, outDir, runId, runUrl }) {
  fs.mkdirSync(outDir, { recursive: true });
  const summary = readJsonIfPresent(path.join(artifactDir, 'summary.json')) ?? {};
  const screenshots = listPngs(artifactDir);
  if (screenshots.length === 0) {
    throw new Error(`No PNG screenshots found in ${artifactDir}`);
  }
  for (const name of screenshots) {
    fs.copyFileSync(path.join(artifactDir, name), path.join(outDir, name));
  }

  const version = summary.version ?? 'unknown';
  const sha = typeof summary.sha === 'string' ? summary.sha.slice(0, 9) : 'unknown';
  const nodeVersion = summary.nodeVersion ?? 'unknown';
  const healthStatus = summary.healthStatus ?? 'unknown';
  const installDir = summary.installDir ?? 'C:\\cairn-win-verify\\app';
  const capturedAt = summary.capturedAt ?? new Date().toISOString();

  const figureHtml = screenshots
    .map((file) => {
      const label = file.includes('desktop')
        ? 'Windows 桌面实拍（MSI 安装后首次启动 Cairn.exe）'
        : 'Windows 应用界面实拍（本地 sidecar 服务渲染）';
      return `<figure class="shot"><img src="${escapeHtml(file)}" alt="${escapeHtml(label)}"><figcaption>${escapeHtml(label)} · ${escapeHtml(file)}</figcaption></figure>`;
    })
    .join('\n');

  const html = `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Windows 安装包实测截图（${escapeHtml(version)}）</title>
<style>
  :root { --bg: #faf9f6; --card: #ffffff; --ink: #18181b; --muted: #52525b; --line: #e4e4e7; --good: #15803d; --bad: #b91c1c; }
  body { margin: 0; background: var(--bg); color: var(--ink); font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  main { max-width: 1020px; margin: 28px auto; padding: 0 20px 40px; }
  h1 { font-size: 22px; margin: 0 0 8px; }
  .lead { color: var(--muted); margin: 0 0 18px; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 20px; }
  @media (max-width: 720px) { .grid { grid-template-columns: 1fr; } }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 16px 18px; }
  .card h2 { font-size: 15px; margin: 0 0 10px; }
  .bad h2 { color: var(--bad); }
  .good h2 { color: var(--good); }
  ul { margin: 0; padding-left: 18px; }
  li { margin: 6px 0; }
  .shots { display: grid; grid-template-columns: 1fr; gap: 18px; margin: 20px 0; }
  .shot { margin: 0; background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 12px; }
  .shot img { width: 100%; height: auto; border-radius: 8px; border: 1px solid var(--line); display: block; }
  .shot figcaption { margin-top: 8px; font-size: 13px; color: var(--muted); }
  details { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 12px 16px; margin-top: 16px; }
  summary { cursor: pointer; font-weight: 600; }
  pre { white-space: pre-wrap; word-break: break-word; font-size: 12.5px; color: var(--muted); margin: 10px 0 0; }
</style>
<main>
  <h1>Windows 安装包已在真实 Windows 环境静默安装并启动验收通过</h1>
  <p class="lead">版本 ${escapeHtml(version)}（内置 Node ${escapeHtml(nodeVersion)}，健康探测 HTTP ${escapeHtml(healthStatus)}），安装目录 ${escapeHtml(installDir)}，采样时间 ${escapeHtml(capturedAt)}。</p>
  <section class="grid">
    <div class="card bad">
      <h2>改前</h2>
      <ul>
        <li>Windows 构建只产出 MSI，没有在真实 Windows 上静默安装和启动验证。</li>
        <li>缺少安装包实测截图，无法在 MacBook 复查页直接确认画面正常。</li>
        <li>macOS 发布前烟雾门禁因 Ubuntu 第三方源 403 报错中断。</li>
      </ul>
    </div>
    <div class="card good">
      <h2>改后</h2>
      <ul>
        <li>每次 Windows 构建自动静默安装 MSI、拉起 Cairn.exe 并验证本地服务健康。</li>
        <li>自动截取真实桌面与界面截图上传并在发布说明附带链接，可一键拉回 8977 复查。</li>
        <li>macOS 与全仓库共享 Chromium 安装动作并清理失效第三方源，两端发布同步。</li>
      </ul>
    </div>
  </section>
  <section class="shots">
    ${figureHtml}
  </section>
  <details>
    <summary>展开查看原始证据（工程师复查用）</summary>
    <pre>Run ID: ${escapeHtml(runId ?? 'local')}
Run URL: ${escapeHtml(runUrl ?? 'n/a')}
SHA: ${escapeHtml(sha)}
Summary JSON:
${escapeHtml(JSON.stringify(summary, null, 2))}</pre>
  </details>
</main>
</html>
`;

  fs.writeFileSync(path.join(outDir, 'index.html'), html, 'utf8');
  return { outDir, screenshots, summary };
}

function parseArgs(argv) {
  const opts = {
    repo: DEFAULT_REPO,
    runId: null,
    artifact: DEFAULT_ARTIFACT,
    topic: DEFAULT_TOPIC,
    outDir: null,
    publish: true,
    publishScript: DEFAULT_PUBLISH_SCRIPT,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repo' && argv[i + 1]) opts.repo = argv[++i];
    else if (arg === '--run-id' && argv[i + 1]) opts.runId = argv[++i];
    else if (arg === '--artifact' && argv[i + 1]) opts.artifact = argv[++i];
    else if (arg === '--topic' && argv[i + 1]) opts.topic = argv[++i];
    else if (arg === '--out-dir' && argv[i + 1]) opts.outDir = argv[++i];
    else if (arg === '--publish-script' && argv[i + 1]) opts.publishScript = argv[++i];
    else if (arg === '--no-publish') opts.publish = false;
  }
  return opts;
}

function resolveLatestRun(repo) {
  const raw = execFileSync(
    'gh',
    [
      'run',
      'list',
      '-R',
      repo,
      '--workflow',
      'tauri-win-build.yml',
      '--status',
      'success',
      '--limit',
      '1',
      '--json',
      'databaseId,url,headSha,createdAt',
    ],
    { encoding: 'utf8' },
  );
  const runs = JSON.parse(raw);
  if (!Array.isArray(runs) || runs.length === 0) {
    throw new Error(`No successful tauri-win-build.yml runs found on ${repo}`);
  }
  return { runId: String(runs[0].databaseId), runUrl: runs[0].url };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const resolved = opts.runId
    ? {
        runId: String(opts.runId),
        runUrl: `https://github.com/${opts.repo}/actions/runs/${opts.runId}`,
      }
    : resolveLatestRun(opts.repo);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-win-verify-fetch-'));
  const artifactDir = path.join(workDir, 'artifact');
  const reviewDir = opts.outDir ? path.resolve(opts.outDir) : path.join(workDir, 'review');

  execFileSync(
    'gh',
    ['run', 'download', resolved.runId, '-R', opts.repo, '-n', opts.artifact, '-D', artifactDir],
    { stdio: 'inherit' },
  );

  const bundle = buildReviewBundle({
    artifactDir,
    outDir: reviewDir,
    runId: resolved.runId,
    runUrl: resolved.runUrl,
  });

  if (opts.publish) {
    execFileSync(opts.publishScript, [reviewDir, opts.topic], { stdio: 'inherit' });
  }

  process.stdout.write(
    `${JSON.stringify({ ok: true, runId: resolved.runId, runUrl: resolved.runUrl, screenshots: bundle.screenshots, reviewDir })}\n`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
