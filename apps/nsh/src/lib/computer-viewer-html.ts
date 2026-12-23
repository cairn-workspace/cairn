import { BROWSER_SCREEN_SCRIPT } from "./browser-screen-script";

export interface ComputerViewerOptions {
  wsUrl: string;
  wsProtocols: string[];
  title: string;
  kind: "browser" | "desktop";
  interactive: boolean;
}

export function buildComputerViewerHtml(opts: ComputerViewerOptions): string {
  const payload = JSON.stringify({
    wsUrl: opts.wsUrl,
    wsProtocols: opts.wsProtocols,
    title: opts.title,
    kind: opts.kind,
    interactive: opts.interactive,
  }).replace(/</g, "\\u003c");

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #484a4d; color: #f4f4f5; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
  .stage { position: relative; width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; background: #484a4d; }
  canvas { max-width: 100%; max-height: 100%; width: auto; height: auto; display: none; outline: none; image-rendering: auto; background: #fff; }
  canvas.live { display: block; transform: scale(1.004); }
  #keys { position: absolute; top: 0; left: 0; width: 1px; height: 1px; padding: 0; border: 0; opacity: 0; resize: none; overflow: hidden; }
  .status { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; padding: 24px; text-align: center; background: #484a4d; opacity: 1; transition: opacity 220ms ease-out; }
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
</style>
</head>
<body>
<div class="stage">
  <canvas id="screen" tabindex="0"></canvas>
  <textarea id="keys" aria-label="在网页里输入" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false"></textarea>
  <div id="status" class="status">
    <div id="dot" class="dots"><span></span><span></span><span></span></div>
    <div id="msg" class="msg">正在连接画面…</div>
    <div id="sub" class="sub"></div>
    <button id="retry" style="display:none">重新连接</button>
  </div>
</div>
<script>
${BROWSER_SCREEN_SCRIPT}
(() => {
  const cfg = ${payload};
  const canvas = document.getElementById("screen");
  const ctx = canvas.getContext("2d");
  const statusEl = document.getElementById("status");
  const dotEl = document.getElementById("dot");
  const msgEl = document.getElementById("msg");
  const subEl = document.getElementById("sub");
  const retryBtn = document.getElementById("retry");
  const td = new TextDecoder();
  const te = new TextEncoder();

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
  let ended = false;
  function live(width, height) {
    swapping = false;
    canvas.classList.add("live");
    statusEl.classList.add("hidden");
    if (shown === width + "x" + height) return;
    shown = width + "x" + height;
    tell({ type: "size", width, height });
  }
  const browser = cfg.kind !== "browser" ? null : createBrowserScreen({
    canvas,
    interactive: () => cfg.interactive,
    send: sendBytes,
    live,
    acted: (what) => tell({ type: "act", ...what }),
    ended: (message) => {
      ended = true;
      canvas.classList.remove("live");
      setStatus(message, "", false);
      dotEl.style.display = "none";
    },
  });

  let ws = null;
  let swapping = false;
  let closed = false;
  let buf = new Uint8Array(0);
  let state = "ver";
  let fbW = 0, fbH = 0;
  let rectsLeft = 0;
  let curRect = null;
  let buttons = 0;
  let serverMinor = 8;

  function append(chunk) {
    const u = new Uint8Array(chunk);
    const next = new Uint8Array(buf.length + u.length);
    next.set(buf, 0);
    next.set(u, buf.length);
    buf = next;
  }
  function need(n) { return buf.length >= n; }
  function take(n) {
    const slice = buf.subarray(0, n);
    buf = buf.subarray(n);
    return slice;
  }
  function u16(a, o) { return (a[o] << 8) | a[o + 1]; }
  function u32(a, o) { return ((a[o] << 24) >>> 0) + (a[o + 1] << 16) + (a[o + 2] << 8) + a[o + 3]; }
  function i16(a, o) { const v = u16(a, o); return v >= 0x8000 ? v - 0x10000 : v; }
  function i32(a, o) { return (a[o] << 24) | (a[o + 1] << 16) | (a[o + 2] << 8) | a[o + 3]; }

  function sendBytes(bytes) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(bytes);
  }

  function requestUpdate(incremental) {
    const b = new Uint8Array(10);
    b[0] = 3;
    b[1] = incremental ? 1 : 0;
    b[2] = 0; b[3] = 0;
    b[4] = 0; b[5] = 0;
    b[6] = (fbW >> 8) & 255; b[7] = fbW & 255;
    b[8] = (fbH >> 8) & 255; b[9] = fbH & 255;
    sendBytes(b);
  }

  function sendSetPixelFormat() {
    const b = new Uint8Array(20);
    b[0] = 0;
    b[4] = 32; b[5] = 24; b[6] = 0; b[7] = 1;
    b[8] = 0; b[9] = 255; b[10] = 0; b[11] = 255; b[12] = 0; b[13] = 255;
    b[14] = 16; b[15] = 8; b[16] = 0;
    sendBytes(b);
  }

  function sendSetEncodings() {
    const encs = [0, 1, -223];
    const b = new Uint8Array(4 + encs.length * 4);
    b[0] = 2;
    b[2] = (encs.length >> 8) & 255;
    b[3] = encs.length & 255;
    const dv = new DataView(b.buffer);
    encs.forEach((e, i) => dv.setInt32(4 + i * 4, e, false));
    sendBytes(b);
  }

  function pump() {
    while (!closed) {
      if (state === "ver") {
        if (!need(12)) return;
        const ver = td.decode(take(12));
        const m = /RFB\\s+(\\d+)\\.(\\d+)/.exec(ver);
        serverMinor = m ? Number(m[2]) : 8;
        const reply = serverMinor >= 8 ? "RFB 003.008\\n" : serverMinor >= 7 ? "RFB 003.007\\n" : "RFB 003.003\\n";
        sendBytes(te.encode(reply));
        state = serverMinor >= 7 ? "sec_list" : "sec_33";
      } else if (state === "sec_33") {
        if (!need(4)) return;
        const sec = u32(take(4), 0);
        if (sec === 1) {
          sendBytes(new Uint8Array([1]));
          state = "init";
        } else if (sec === 0) {
          state = "err_len";
        } else {
          setStatus("远端需要不支持的认证方式", "RFB security type=" + sec, true);
          ws.close();
          return;
        }
      } else if (state === "sec_list") {
        if (!need(1)) return;
        const count = buf[0];
        if (!need(1 + count)) return;
        take(1);
        const types = Array.from(take(count));
        if (count === 0) { state = "err_len"; continue; }
        if (types.includes(1)) {
          sendBytes(new Uint8Array([1]));
          state = serverMinor >= 8 ? "sec_res" : "init";
          if (state === "init") sendBytes(new Uint8Array([1]));
        } else {
          setStatus("远端需要额外认证", "支持的认证类型：" + types.join(", "), true);
          ws.close();
          return;
        }
      } else if (state === "sec_res") {
        if (!need(4)) return;
        const res = u32(take(4), 0);
        if (res === 0) {
          sendBytes(new Uint8Array([1]));
          state = "init";
        } else {
          state = "err_len";
        }
      } else if (state === "err_len") {
        if (!need(4)) return;
        const len = u32(take(4), 0);
        state = "err_msg:" + len;
      } else if (state.startsWith("err_msg:")) {
        const len = Number(state.slice(8));
        if (!need(len)) return;
        setStatus("画面握手失败", td.decode(take(len)), true);
        ws.close();
        return;
      } else if (state === "init") {
        if (!need(24)) return;
        const hdr = take(24);
        fbW = u16(hdr, 0);
        fbH = u16(hdr, 2);
        const nameLen = u32(hdr, 20);
        state = "init_name:" + nameLen;
      } else if (state.startsWith("init_name:")) {
        const len = Number(state.slice(10));
        if (!need(len)) return;
        take(len);
        if (canvas.width !== fbW || canvas.height !== fbH) {
          canvas.width = Math.max(1, fbW);
          canvas.height = Math.max(1, fbH);
        }
        live(fbW, fbH);
        sendSetPixelFormat();
        sendSetEncodings();
        requestUpdate(false);
        state = "msg";
      } else if (state === "msg") {
        if (!need(1)) return;
        const t = buf[0];
        if (t === 0) {
          if (!need(4)) return;
          const hdr = take(4);
          rectsLeft = u16(hdr, 2);
          state = rectsLeft > 0 ? "rect_hdr" : "msg";
          if (rectsLeft === 0) requestUpdate(true);
        } else if (t === 1) {
          if (!need(6)) return;
          const n = u16(buf, 4);
          if (!need(6 + n * 6)) return;
          take(6 + n * 6);
        } else if (t === 2) {
          take(1);
        } else if (t === 3) {
          if (!need(8)) return;
          const len = u32(buf, 4);
          if (!need(8 + len)) return;
          take(8 + len);
        } else {
          setStatus("收到未知 RFB 消息", "type=" + t, true);
          ws.close();
          return;
        }
      } else if (state === "rect_hdr") {
        if (!need(12)) return;
        const hdr = take(12);
        curRect = { x: u16(hdr, 0), y: u16(hdr, 2), w: u16(hdr, 4), h: u16(hdr, 6), enc: i32(hdr, 8) };
        if (curRect.enc === -223) {
          fbW = curRect.w; fbH = curRect.h;
          canvas.width = Math.max(1, fbW);
          canvas.height = Math.max(1, fbH);
          rectsLeft -= 1;
          state = rectsLeft > 0 ? "rect_hdr" : "msg";
          if (rectsLeft === 0) requestUpdate(false);
        } else if (curRect.enc === 0) {
          state = "rect_raw";
        } else if (curRect.enc === 1) {
          state = "rect_copy";
        } else {
          setStatus("暂不支持此视频编码", "encoding=" + curRect.enc, true);
          ws.close();
          return;
        }
      } else if (state === "rect_raw") {
        const bytes = curRect.w * curRect.h * 4;
        if (!need(bytes)) return;
        const px = take(bytes);
        if (curRect.w > 0 && curRect.h > 0) {
          const img = ctx.createImageData(curRect.w, curRect.h);
          const d = img.data;
          for (let i = 0; i < px.length; i += 4) {
            d[i] = px[i + 2];
            d[i + 1] = px[i + 1];
            d[i + 2] = px[i];
            d[i + 3] = 255;
          }
          ctx.putImageData(img, curRect.x, curRect.y);
        }
        rectsLeft -= 1;
        state = rectsLeft > 0 ? "rect_hdr" : "msg";
        if (rectsLeft === 0) requestUpdate(true);
      } else if (state === "rect_copy") {
        if (!need(4)) return;
        const src = take(4);
        const sx = u16(src, 0), sy = u16(src, 2);
        const img = ctx.getImageData(sx, sy, curRect.w, curRect.h);
        ctx.putImageData(img, curRect.x, curRect.y);
        rectsLeft -= 1;
        state = rectsLeft > 0 ? "rect_hdr" : "msg";
        if (rectsLeft === 0) requestUpdate(true);
      } else {
        return;
      }
    }
  }

  function pointerCoords(ev) {
    const r = canvas.getBoundingClientRect();
    const x = Math.max(0, Math.min(fbW - 1, Math.round(((ev.clientX - r.left) / Math.max(1, r.width)) * fbW)));
    const y = Math.max(0, Math.min(fbH - 1, Math.round(((ev.clientY - r.top) / Math.max(1, r.height)) * fbH)));
    return [x, y];
  }
  function sendPointer(mask, x, y) {
    if (!cfg.interactive) return;
    const b = new Uint8Array(6);
    b[0] = 5; b[1] = mask;
    b[2] = (x >> 8) & 255; b[3] = x & 255;
    b[4] = (y >> 8) & 255; b[5] = y & 255;
    sendBytes(b);
  }
  if (!browser) {
  canvas.addEventListener("mousemove", (e) => { const [x, y] = pointerCoords(e); sendPointer(buttons, x, y); });
  canvas.addEventListener("mousedown", (e) => { buttons |= 1 << e.button; const [x, y] = pointerCoords(e); sendPointer(buttons, x, y); });
  canvas.addEventListener("mouseup", (e) => { buttons &= ~(1 << e.button); const [x, y] = pointerCoords(e); sendPointer(buttons, x, y); });
  canvas.addEventListener("wheel", (e) => {
    if (!cfg.interactive) return;
    const [x, y] = pointerCoords(e);
    const bit = e.deltaY < 0 ? 8 : 16;
    sendPointer(buttons | bit, x, y);
    sendPointer(buttons, x, y);
  }, { passive: true });
  canvas.addEventListener("keydown", (e) => {
    if (!cfg.interactive) return;
    const map = { Enter: 0xff0d, Backspace: 0xff08, Tab: 0xff09, Escape: 0xff1b, ArrowLeft: 0xff51, ArrowUp: 0xff52, ArrowRight: 0xff53, ArrowDown: 0xff54, Delete: 0xffff };
    const ks = map[e.key] || (e.key.length === 1 ? e.key.charCodeAt(0) : 0);
    if (!ks) return;
    e.preventDefault();
    for (const down of [1, 0]) {
      const b = new Uint8Array(8);
      b[0] = 4; b[1] = down;
      b[4] = (ks >>> 24) & 255; b[5] = (ks >>> 16) & 255; b[6] = (ks >>> 8) & 255; b[7] = ks & 255;
      sendBytes(b);
    }
  });
  }

  function connect() {
    closed = false;
    buf = new Uint8Array(0);
    state = "ver";
    ended = false;
    dotEl.style.display = "";
    if (browser) browser.open();
    if (!swapping) setStatus("正在连接画面…", cfg.title || "", false);
    try {
      ws = cfg.wsProtocols && cfg.wsProtocols.length > 0 ? new WebSocket(cfg.wsUrl, cfg.wsProtocols) : new WebSocket(cfg.wsUrl);
    } catch (err) {
      setStatus("无法创建画面连接", String(err), true);
      return;
    }
    const mine = ws;
    ws.binaryType = "arraybuffer";
    ws.onmessage = (ev) => {
      if (mine !== ws) return;
      if (ev.data instanceof ArrayBuffer) {
        if (browser) return browser.receive(ev.data);
        append(ev.data);
        pump();
      }
    };
    ws.onclose = () => {
      if (closed || ended || mine !== ws) return;
      const wasLive = canvas.classList.contains("live") && !swapping;
      canvas.classList.remove("live");
      swapping = false;
      if (!wasLive) return window.cairnFailed("画面连接断开了");
      setStatus("正在重新连接…", cfg.title || "", false);
      tell({ type: "reconnect" });
    };
  }

  window.cairnFailed = (message) => setStatus(message, cfg.title || "", true);
  window.cairnSession = (next) => {
    Object.assign(cfg, next);
    const old = ws;
    swapping = canvas.classList.contains("live");
    buttons = 0;
    connect();
    if (old) { try { old.close(); } catch {} }
    if (cfg.interactive) (browser || canvas).focus();
  };

  retryBtn.onclick = () => {
    setStatus("正在重新连接…", cfg.title || "", false);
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
