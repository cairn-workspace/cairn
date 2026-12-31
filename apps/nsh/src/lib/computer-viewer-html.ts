import { getLocale, t } from "../i18n";
import { BROWSER_SCREEN_SCRIPT } from "./browser-screen-script";
import { DESKTOP_SCREEN_SCRIPT } from "./desktop-screen-script";

export interface ViewerSocket {
  wsUrl: string;
  wsProtocols: string[];
}

export interface ComputerViewerOptions extends ViewerSocket {
  acts: ViewerSocket | null;
  title: string;
  kind: "browser" | "desktop";
  interactive: boolean;
}

const escapeHtml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function buildComputerViewerHtml(opts: ComputerViewerOptions): string {
  const payload = JSON.stringify(opts).replace(/</g, "\\u003c");
  const copy = {
    browserClosed: t("viewer.browserClosed"),
    cannotOpen: t("viewer.cannotOpen"),
    connecting: t("viewer.connecting"),
    cannotCreateConn: t("viewer.cannotCreateConn"),
    disconnected: t("viewer.disconnected"),
    reconnecting: t("viewer.reconnecting"),
    streamInterrupted: t("viewer.streamInterrupted"),
    extraAuthPrefix: t("viewer.extraAuthPrefix"),
    extraAuthSep: t("viewer.extraAuthSep"),
    extraAuthSuffix: t("viewer.extraAuthSuffix"),
    unsupportedEncodingPrefix: t("viewer.unsupportedEncodingPrefix"),
    unsupportedEncodingSuffix: t("viewer.unsupportedEncodingSuffix"),
    unknownRfbPrefix: t("viewer.unknownRfbPrefix"),
    unknownRfbSuffix: t("viewer.unknownRfbSuffix"),
  };
  const copyJson = JSON.stringify(copy).replace(/</g, "\\u003c");

  return `<!doctype html>
<html lang="${getLocale()}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover" />
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #2c2d30; color: #f4f4f5; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
  .stage { position: relative; width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; background: #2c2d30; touch-action: none; user-select: none; -webkit-user-select: none; overflow: hidden; }
  .nav-progress { position: absolute; top: 0; left: 0; right: 0; height: 2px; z-index: 30; pointer-events: none; opacity: 0; transition: opacity 180ms ease-out; }
  .nav-progress.active { opacity: 1; }
  .nav-progress-bar { height: 100%; width: 0%; background: #007aff; transition: width 420ms cubic-bezier(0.22, 1, 0.36, 1); }
  canvas { max-width: 100%; max-height: 100%; width: auto; height: auto; display: block; opacity: 0; transform: scale(0.992); transition: opacity 240ms cubic-bezier(0.22, 1, 0.36, 1), transform 240ms cubic-bezier(0.22, 1, 0.36, 1); outline: none; image-rendering: auto; background: #fff; touch-action: none; transform-origin: center center; }
  canvas.live { opacity: 1; transform: scale(1); }
  #keys { position: absolute; top: 0; left: 0; width: 1px; height: 1px; padding: 0; border: 0; opacity: 0; resize: none; overflow: hidden; }
  .status { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; padding: 24px; text-align: center; background: #2c2d30; opacity: 1; transition: opacity 220ms ease-out; }
  .status.hidden { opacity: 0; pointer-events: none; }
  .dots { display: flex; align-items: center; gap: 6px; }
  .dots span { width: 6px; height: 6px; border-radius: 99px; background: rgba(255,255,255,0.88); animation: dotPulse 1.1s infinite ease-in-out; }
  .dots span:nth-child(2) { animation-delay: 0.16s; }
  .dots span:nth-child(3) { animation-delay: 0.32s; }
  @keyframes dotPulse { 0%, 80%, 100% { opacity: 0.3; transform: scale(0.8); } 40% { opacity: 1; transform: scale(1); } }
  .dots.err span { background: #ef4444; animation: none; opacity: 1; }
  .msg { font-size: 13px; font-weight: 500; color: rgba(255,255,255,0.92); }
  .sub { font-size: 11px; color: rgba(255,255,255,0.58); max-width: 320px; word-break: break-word; }
  button { margin-top: 4px; padding: 6px 14px; border-radius: 99px; border: 1px solid rgba(255,255,255,0.22); background: rgba(255,255,255,0.14); color: #fff; font-size: 12px; font-weight: 500; cursor: pointer; }
  button:hover { background: rgba(255,255,255,0.24); }
  @media (prefers-color-scheme: light) {
    html, body, .stage, .status { background: #f4f4f6; color: #18181b; }
    .dots span { background: rgba(24,24,27,0.72); }
    .msg { color: #3f3f46; }
    .sub { color: #71717a; }
    button { border-color: rgba(24,24,27,0.16); background: rgba(24,24,27,0.06); color: #18181b; }
    button:hover { background: rgba(24,24,27,0.12); }
  }
  #touch-keys { display: none; position: fixed; left: 0; right: 0; bottom: env(safe-area-inset-bottom, 0px); z-index: 20; padding: 6px 8px; gap: 6px; align-items: center; justify-content: center; flex-wrap: nowrap; overflow-x: auto; background: rgba(24,24,27,0.86); backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px); border-top: 1px solid rgba(255,255,255,0.12); }
  #touch-keys button { margin-top: 0; padding: 6px 10px; border-radius: 8px; font-size: 12px; flex: 0 0 auto; }
  #touch-keys button.active { background: rgba(59,130,246,0.65); border-color: rgba(147,197,253,0.7); }
  @media (pointer: coarse) { #touch-keys.visible { display: flex; } }
</style>
</head>
<body>
<div class="stage">
  <div id="nav-progress" class="nav-progress"><div id="nav-progress-bar" class="nav-progress-bar"></div></div>
  <canvas id="screen" tabindex="0"></canvas>
  <textarea id="keys" aria-label="${escapeHtml(t("viewer.typeInPage"))}" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false"></textarea>
  <div id="touch-keys" role="toolbar" aria-label="${escapeHtml(t("viewer.touchKeys"))}">
    <button type="button" data-key="Escape">Esc</button>
    <button type="button" data-key="Tab">Tab</button>
    <button type="button" data-key="Control" data-sticky="1">Ctrl</button>
    <button type="button" data-key="ArrowLeft">←</button>
    <button type="button" data-key="ArrowUp">↑</button>
    <button type="button" data-key="ArrowDown">↓</button>
    <button type="button" data-key="ArrowRight">→</button>
    <button type="button" id="kb-toggle">${escapeHtml(t("viewer.keyboard"))}</button>
    <button type="button" id="zoom-reset">1×</button>
  </div>
  <div id="status" class="status">
    <div id="dot" class="dots"><span></span><span></span><span></span></div>
    <div id="msg" class="msg">${escapeHtml(t("viewer.connecting"))}</div>
    <div id="sub" class="sub"></div>
    <button id="retry" style="display:none">${escapeHtml(t("viewer.reconnect"))}</button>
  </div>
</div>
<script>
window.CAIRN_VIEWER_COPY = ${copyJson};
${BROWSER_SCREEN_SCRIPT}
${DESKTOP_SCREEN_SCRIPT}
(() => {
  const cfg = ${payload};
  const canvas = document.getElementById("screen");
  const statusEl = document.getElementById("status");
  const dotEl = document.getElementById("dot");
  const msgEl = document.getElementById("msg");
  const subEl = document.getElementById("sub");
  const retryBtn = document.getElementById("retry");
  const navProgress = document.getElementById("nav-progress");
  const navProgressBar = document.getElementById("nav-progress-bar");
  let navPending = false;
  let navTimer = 0;

  function setNavigating(active) {
    clearTimeout(navTimer);
    if (!navProgress || !navProgressBar) return;
    if (active) {
      navPending = true;
      navProgressBar.style.transition = "none";
      navProgressBar.style.width = "12%";
      navProgress.classList.add("active");
      requestAnimationFrame(() => {
        navProgressBar.style.transition = "width 420ms cubic-bezier(0.22, 1, 0.36, 1)";
        navProgressBar.style.width = "74%";
      });
    } else if (navPending) {
      navPending = false;
      navProgressBar.style.transition = "width 180ms ease-out";
      navProgressBar.style.width = "100%";
      navTimer = setTimeout(() => {
        navProgress.classList.remove("active");
        navProgressBar.style.width = "0%";
      }, 220);
    }
  }

  function setStatus(msg, sub, isErr) {
    statusEl.classList.remove("hidden");
    msgEl.textContent = msg;
    subEl.textContent = sub || "";
    dotEl.className = isErr ? "dots err" : "dots";
    retryBtn.style.display = isErr ? "inline-block" : "none";
  }

  const tell = (message) => {
    if (window.nsh && window.nsh.postMessage) window.nsh.postMessage(JSON.stringify(message));
  };
  let shown = "";
  let frameSent = false;
  let ended = false;
  function live(width, height) {
    swapping = false;
    canvas.classList.add("live");
    statusEl.classList.add("hidden");
    const touchKeys = document.getElementById("touch-keys");
    if (touchKeys) touchKeys.classList.toggle("visible", Boolean(cfg.interactive));
    if (!frameSent || navPending) {
      frameSent = true;
      setNavigating(false);
      tell({ type: "frame", width, height });
    }
    if (shown === width + "x" + height) return;
    shown = width + "x" + height;
    tell({ type: "size", width, height });
  }
  let ws = null;
  let swapping = false;
  let closed = false;

  function sendBytes(bytes) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(bytes);
  }
  const screen = (cfg.kind === "browser" ? createBrowserScreen : createDesktopScreen)({
    canvas,
    interactive: () => cfg.interactive,
    send: sendBytes,
    live,
    acted: (what) => tell({ type: "act", ...what }),
    url: (url, title) => tell({ type: "url", url, title }),
    tabs: (tabs) => tell({ type: "tabs", tabs }),
    ended: (message) => {
      ended = true;
      canvas.classList.remove("live");
      setStatus(message, "", false);
      dotEl.style.display = "none";
    },
    failed: (message) => {
      ended = true;
      ws.close();
      setStatus(window.CAIRN_VIEWER_COPY.cannotOpen, message, true);
    },
  });

  let actsWs = null;
  function followActs() {
    if (actsWs) actsWs.close();
    actsWs = cfg.acts ? new WebSocket(cfg.acts.wsUrl, cfg.acts.wsProtocols) : null;
    if (!actsWs) return;
    const lines = new TextDecoder();
    let pending = "";
    actsWs.binaryType = "arraybuffer";
    actsWs.onmessage = (ev) => {
      pending += lines.decode(ev.data, { stream: true });
      const whole = pending.split("\\n");
      pending = whole.pop();
      for (const line of whole) tell({ type: "act", ...JSON.parse(line) });
    };
  }

  function connect() {
    closed = false;
    ended = false;
    dotEl.style.display = "";
    screen.open();
    followActs();
    if (!swapping) setStatus(window.CAIRN_VIEWER_COPY.connecting, cfg.title || "", false);
    try {
      ws = new WebSocket(cfg.wsUrl, cfg.wsProtocols);
    } catch (err) {
      setStatus(window.CAIRN_VIEWER_COPY.cannotCreateConn, String(err), true);
      return;
    }
    const mine = ws;
    ws.binaryType = "arraybuffer";
    ws.onmessage = (ev) => {
      if (mine !== ws) return;
      if (ev.data instanceof ArrayBuffer) screen.receive(ev.data);
    };
    ws.onclose = (ev) => {
      if (closed || ended || mine !== ws) return;
      const wasLive = canvas.classList.contains("live") && !swapping;
      const code = ev && typeof ev.code === "number" ? ev.code : 0;
      const reason = ev && typeof ev.reason === "string" ? ev.reason.trim() : "";
      canvas.classList.remove("live");
      swapping = false;
      tell({ type: "closed", code, reason, wasLive });
      if (!wasLive) {
        const diag = code ? "ws " + code + (reason ? ": " + reason : "") : "";
        const detail = [cfg.title, diag].filter(Boolean).join(" · ");
        return window.cairnFailed(window.CAIRN_VIEWER_COPY.disconnected, detail);
      }
      setStatus(window.CAIRN_VIEWER_COPY.reconnecting, cfg.title || "", false);
      tell({ type: "reconnect" });
    };
  }

  window.cairnPrepareSwap = () => {
    swapping = true;
  };
  window.cairnNavigating = (active) => {
    setNavigating(Boolean(active));
  };
  window.cairnFailed = (message, detail) => {
    swapping = false;
    setStatus(message, detail || cfg.title || "", true);
  };
  window.cairnSession = (next) => {
    Object.assign(cfg, next);
    const old = ws;
    swapping = canvas.classList.contains("live");
    connect();
    if (old) { try { old.close(); } catch {} }
    if (cfg.interactive) screen.focus();
  };

  retryBtn.onclick = () => {
    setStatus(window.CAIRN_VIEWER_COPY.reconnecting, cfg.title || "", false);
    tell({ type: "reconnect" });
  };
  window.addEventListener("beforeunload", () => {
    closed = true;
    if (ws) { try { ws.close(); } catch {} }
  });
  connect();
})();
</script>
</body>
</html>`;
}
