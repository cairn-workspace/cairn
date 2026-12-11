import { INSECURE_HOST_LINE } from './connections.js';
import type { DesktopLocale } from './locale.js';

export interface OfflinePageInput {
  locale: DesktopLocale;
  hostName: string;
  hostUrl: string;
  remote: boolean;
  // The saved address is plain http to another computer: retrying it cannot help, so the page asks for its
  // https address or this computer.
  insecure?: boolean;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function offlinePageHtml(input: OfflinePageInput): string {
  const zh = input.locale === 'zh';
  const title = zh ? `无法连接 ${input.hostName}` : `Cannot connect to ${input.hostName}`;
  const insecure = input.remote && input.insecure === true;
  const insecureText = INSECURE_HOST_LINE[input.locale];
  const subtitle = insecure
    ? insecureText
    : zh
      ? `你的任务和对话保存在 ${input.hostName} 上。恢复连接后页面自动打开。`
      : `Your tasks and conversations stay on ${input.hostName}. Cairn opens automatically once it responds.`;
  const retryLabel = zh ? '立即重试' : 'Retry now';
  const retryingLabel = zh ? '正在连接…' : 'Connecting…';
  const autoRetryStatus = zh ? '正在自动重试…' : 'Retrying automatically…';
  const changeLabel = zh ? '更换服务器地址' : 'Change server address';
  const localLabel = zh ? '改用本机' : 'Use this computer';
  const switchingLocalLabel = zh ? '正在切换到本机…' : 'Switching to this computer…';
  const addressLabel = zh ? '新的服务器地址' : 'New server address';
  const saveLabel = zh ? '连接' : 'Connect';
  const savingLabel = zh ? '正在连接…' : 'Connecting…';
  const cancelLabel = zh ? '取消' : 'Cancel';
  const invalidText = zh
    ? '地址格式有误，请填写 https:// 开头的地址。'
    : 'Enter an address that starts with https://.';
  const noAnswerText = zh
    ? '无法连接这个地址，请检查后重试。'
    : 'That address does not respond. Check it and try again.';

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
    --line: rgb(0 0 0 / 0.1);
    --secondary-bg: rgb(0 0 0 / 0.045);
    --secondary-line: rgb(0 0 0 / 0.24);
    --hover: rgb(0 0 0 / 0.08);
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
      --line: rgb(255 255 255 / 0.1);
      --secondary-bg: rgb(255 255 255 / 0.06);
      --secondary-line: rgb(255 255 255 / 0.22);
      --hover: rgb(255 255 255 / 0.11);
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
    padding: 24px;
    background: var(--canvas);
    color: var(--ink);
    font: 14px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
    -webkit-app-region: drag;
  }
  .card {
    width: 100%;
    max-width: 400px;
    padding: 24px;
    border-radius: 12px;
    background: var(--card);
    border: 1px solid var(--line);
    display: flex;
    flex-direction: column;
    gap: 12px;
    -webkit-app-region: no-drag;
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
  .meta {
    font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, monospace;
    font-size: 12px;
    color: var(--ink-3);
    word-break: break-all;
  }
  .actions {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 4px;
  }
  button {
    width: 100%;
    min-height: 36px;
    padding: 8px 14px;
    border-radius: 8px;
    font: 500 13px/1.2 inherit;
    cursor: pointer;
    border: 1px solid transparent;
    touch-action: manipulation;
    user-select: none;
  }
  button:focus-visible {
    outline: 2px solid #c27829;
    outline-offset: 2px;
  }
  button:disabled {
    opacity: 0.6;
    cursor: default;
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
  .btn-secondary:hover:not(:disabled) {
    background: var(--hover);
  }
  form {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  form[hidden], .actions[hidden] {
    display: none;
  }
  label {
    font-size: 12px;
    color: var(--ink-2);
  }
  input {
    width: 100%;
    min-height: 36px;
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid var(--line);
    background: var(--canvas);
    color: var(--ink);
    font: 13px/1.2 "JetBrains Mono", ui-monospace, SFMono-Regular, monospace;
  }
  input:focus-visible {
    outline: 2px solid #c27829;
    outline-offset: 1px;
  }
  .row {
    display: flex;
    gap: 8px;
  }
  .error {
    color: #c0392b;
    font-size: 12px;
  }
  .status {
    text-align: center;
    font-size: 12px;
    color: var(--ink-3);
    font-variant-numeric: tabular-nums;
  }
</style>
</head>
<body>
  <main class="card" data-testid="desktop-offline-page">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(subtitle)}</p>
    <p class="meta">${escapeHtml(input.hostUrl)}</p>
    <div class="actions" id="actions">
      ${insecure ? '' : `<button type="button" class="btn-primary" id="retry-btn">${escapeHtml(retryLabel)}</button>`}
      ${
        input.remote
          ? `<button type="button" class="${insecure ? 'btn-primary' : 'btn-secondary'}" id="change-btn" data-testid="offline-change-address">${escapeHtml(changeLabel)}</button>
      <button type="button" class="btn-secondary" id="local-btn" data-testid="offline-use-local">${escapeHtml(localLabel)}</button>`
          : ''
      }
      ${insecure ? '' : `<p class="status" role="status">${escapeHtml(autoRetryStatus)}</p>`}
    </div>
    ${
      input.remote
        ? `<form id="address-form" data-testid="offline-address-form" hidden novalidate>
      <label for="address-input">${escapeHtml(addressLabel)}</label>
      <input id="address-input" type="url" inputmode="url" autocomplete="off" spellcheck="false" value="${escapeHtml(input.hostUrl)}">
      <p class="error" id="address-error" role="alert" hidden></p>
      <div class="row">
        <button type="button" class="btn-secondary" id="address-cancel">${escapeHtml(cancelLabel)}</button>
        <button type="submit" class="btn-primary" id="address-save">${escapeHtml(saveLabel)}</button>
      </div>
    </form>`
        : ''
    }
  </main>
  <script>
    const retryBtn = document.getElementById('retry-btn');
    const idleLabel = ${JSON.stringify(retryLabel)};
    const busyLabel = ${JSON.stringify(retryingLabel)};
    let busy = false;
    retryBtn?.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      retryBtn.disabled = true;
      retryBtn.textContent = busyLabel;
      try {
        const ok = await window.cairnDesktop?.host?.retry?.();
        if (!ok) {
          busy = false;
          retryBtn.disabled = false;
          retryBtn.textContent = idleLabel;
        }
      } catch {
        busy = false;
        retryBtn.disabled = false;
        retryBtn.textContent = idleLabel;
      }
    });
    const host = window.cairnDesktop?.host;
    const actions = document.getElementById('actions');
    const form = document.getElementById('address-form');
    const input = document.getElementById('address-input');
    const errorLine = document.getElementById('address-error');
    const saveBtn = document.getElementById('address-save');
    const localBtn = document.getElementById('local-btn');
    const copy = ${JSON.stringify({ saveLabel, savingLabel, invalidText, insecureText, noAnswerText, switchingLocalLabel, localLabel })};
    const showError = (text) => {
      errorLine.textContent = text;
      errorLine.hidden = text === '';
    };
    document.getElementById('change-btn')?.addEventListener('click', () => {
      actions.hidden = true;
      form.hidden = false;
      showError('');
      input.focus();
      input.select();
    });
    document.getElementById('address-cancel')?.addEventListener('click', () => {
      form.hidden = true;
      actions.hidden = false;
    });
    form?.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (saveBtn.disabled) return;
      saveBtn.disabled = true;
      saveBtn.textContent = copy.savingLabel;
      showError('');
      let outcome = null;
      try {
        outcome = await host?.changeAddress?.(input.value);
      } catch {
        outcome = null;
      }
      if (outcome?.ok === true) return;
      saveBtn.disabled = false;
      saveBtn.textContent = copy.saveLabel;
      showError(
        outcome?.reason === 'invalid'
          ? copy.invalidText
          : outcome?.reason === 'insecure'
            ? copy.insecureText
            : copy.noAnswerText,
      );
    });
    localBtn?.addEventListener('click', async () => {
      if (localBtn.disabled) return;
      localBtn.disabled = true;
      localBtn.textContent = copy.switchingLocalLabel;
      try {
        if ((await host?.switch?.('local')) == null) throw new Error('refused');
      } catch {
        localBtn.disabled = false;
        localBtn.textContent = copy.localLabel;
      }
    });
  </script>
</body>
</html>`;
}
