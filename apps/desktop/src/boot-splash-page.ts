import type { DesktopLocale } from './locale.js';

export const BOOT_SPLASH_ACTIONS = {
  openLogs: 'cairn-boot://open-logs',
  retry: 'cairn-boot://retry',
} as const;

export type BootSplashInput =
  | {
      locale: DesktopLocale;
      stage: 'starting';
    }
  | {
      locale: DesktopLocale;
      stage: 'error';
      reason: string;
      logPath: string;
    };

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function bootSplashHtml(input: BootSplashInput): string {
  const zh = input.locale === 'zh';
  const title =
    input.stage === 'starting' ? 'Cairn' : zh ? 'Cairn 启动未完成' : 'Cairn did not start';
  const statusCopy = zh ? '正在启动本机服务…' : 'Starting local service…';
  const subCopy = zh
    ? '准备就绪后会自动打开主窗口。'
    : 'Main window opens automatically once ready.';
  const errorHint = zh
    ? '本机服务未能正常启动，可先查看日志或重新启动。'
    : 'The local service failed to start. Check the log file or retry startup.';
  const openLogsLabel = zh ? '查看日志' : 'Open logs';
  const retryLabel = zh ? '重试启动' : 'Retry startup';

  const bodyContent =
    input.stage === 'starting'
      ? `<div class="starting">
  <div class="brand-row">
    <svg aria-hidden="true" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M12 20a8 8 0 1 0-7.45-5.05" />
      <path d="M12 16a4 4 0 1 0-3.46-2" />
      <circle cx="12" cy="12" r="1.25" fill="currentColor" stroke="none" />
    </svg>
    <h1>Cairn</h1>
  </div>
  <p class="status">${escapeHtml(statusCopy)}</p>
  <p class="hint">${escapeHtml(subCopy)}</p>
  <div class="track" role="progressbar" aria-label="${escapeHtml(statusCopy)}"><div class="bar"></div></div>
</div>`
      : `<div class="recovery">
  <h1>${escapeHtml(title)}</h1>
  <p>${escapeHtml(errorHint)}</p>
  <pre class="reason">${escapeHtml(input.reason)}</pre>
  <div class="log-path">${escapeHtml(input.logPath)}</div>
  <div class="actions">
    <a class="btn btn-primary" href="${BOOT_SPLASH_ACTIONS.retry}">${escapeHtml(retryLabel)}</a>
    <a class="btn btn-secondary" href="${BOOT_SPLASH_ACTIONS.openLogs}">${escapeHtml(openLogsLabel)}</a>
  </div>
</div>`;

  return `<!doctype html>
<html lang="${zh ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${escapeHtml(title)}</title>
<style>
  :root {
    color-scheme: light;
    --canvas: #f4f4f4;
    --card: #fbfbfb;
    --ink: #1f2328;
    --ink-2: #5f6165;
    --ink-3: #5f6165;
    --line: rgb(0 0 0 / 0.12);
    --secondary-bg: rgb(0 0 0 / 0.055);
    --secondary-line: rgb(0 0 0 / 0.24);
    --hover: rgb(0 0 0 / 0.09);
    --primary: #0062f6;
    --on-primary: #ffffff;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      color-scheme: dark;
      --canvas: #292c2f;
      --card: #12161c;
      --ink: #e6edf3;
      --ink-2: #b7bbc0;
      --ink-3: #b7bbc0;
      --line: rgb(255 255 255 / 0.12);
      --secondary-bg: rgb(255 255 255 / 0.07);
      --secondary-line: rgb(255 255 255 / 0.24);
      --hover: rgb(255 255 255 / 0.12);
      --primary: #1c63c7;
      --on-primary: #ffffff;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100dvh;
    display: grid;
    place-items: center;
    padding: 20px 26px;
    background: var(--canvas);
    color: var(--ink);
    font: 14px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
    -webkit-app-region: drag;
  }
  .starting, .recovery {
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: 10px;
    -webkit-app-region: no-drag;
  }
  .brand-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  h1 {
    margin: 0;
    font-size: 16px;
    font-weight: 600;
    line-height: 1.4;
  }
  p {
    margin: 0;
    font-size: 13px;
    color: var(--ink-2);
    line-height: 1.5;
  }
  .hint {
    color: var(--ink-3);
  }
  .track {
    margin-top: 6px;
    width: 100%;
    height: 3px;
    border-radius: 999px;
    background: var(--line);
    overflow: hidden;
  }
  .bar {
    width: 38%;
    height: 100%;
    border-radius: 999px;
    background: var(--ink);
    animation: slide 1.4s ease-in-out infinite;
  }
  @keyframes slide {
    0% { transform: translateX(-100%); }
    100% { transform: translateX(300%); }
  }
  @media (prefers-reduced-motion: reduce) {
    .bar {
      width: 55%;
      animation: none;
      transform: none;
    }
  }
  .reason {
    margin: 2px 0 0;
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--line);
    background: var(--canvas);
    color: var(--ink);
    font: 12px/1.45 "JetBrains Mono", ui-monospace, SFMono-Regular, monospace;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 110px;
    overflow: auto;
  }
  .log-path {
    font: 11px/1.4 "JetBrains Mono", ui-monospace, SFMono-Regular, monospace;
    color: var(--ink-3);
    word-break: break-all;
  }
  .actions {
    display: flex;
    gap: 8px;
    margin-top: 6px;
  }
  .btn {
    flex: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 36px;
    padding: 8px 14px;
    border-radius: 8px;
    font: 500 13px/1.2 inherit;
    text-decoration: none;
    border: 1px solid transparent;
    cursor: pointer;
    user-select: none;
  }
  .btn:focus-visible {
    outline: 2px solid #c27829;
    outline-offset: 2px;
  }
  .btn-primary {
    background: var(--primary);
    color: var(--on-primary);
  }
  .btn-secondary {
    background: var(--secondary-bg);
    color: var(--ink);
    border-color: var(--secondary-line);
  }
  .btn-secondary:hover {
    background: var(--hover);
  }
</style>
</head>
<body>${bodyContent}</body>
</html>`;
}
