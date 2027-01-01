export const BROWSER_SCREEN_SCRIPT = String.raw`
function createBrowserScreen(host) {
  const canvas = host.canvas;
  const keys = document.getElementById("keys");
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const page = { width: 1280, height: 720 };
  const press = { at: 0, x: 0, y: 0, count: 0 };
  let pending = "";
  let settle = 0;
  let composing = false;

  const post = (lines) => host.send(encoder.encode(lines.map((line) => JSON.stringify(line) + "\n").join("")));
  const input = (...lines) => { if (host.interactive()) post(lines); };
  const positive = (value, fallback) => (typeof value === "number" && value > 0 ? value : fallback);
  const modifiers = (e) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);

  function point(e) {
    const box = canvas.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return null;
    const x = Math.round(((e.clientX - box.left) / box.width) * page.width);
    const y = Math.round(((e.clientY - box.top) / box.height) * page.height);
    return x < 0 || y < 0 || x > page.width || y > page.height ? null : { x, y };
  }

  async function draw(frame) {
    if (typeof frame.data !== "string") return;
    page.width = positive(frame.metadata && frame.metadata.deviceWidth, page.width);
    clearTimeout(settle);
    settle = setTimeout(() => post([{ type: "config", quality: 88 }]), 400);
    const bytes = Uint8Array.from(atob(frame.data), (c) => c.charCodeAt(0));
    const picture = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" })).catch(() => null);
    post([{ type: "ack", seq: frame.seq }]);
    if (!picture) return;
    page.height = Math.round((page.width * picture.height) / picture.width);
    if (canvas.width !== picture.width) canvas.width = picture.width;
    if (canvas.height !== picture.height) canvas.height = picture.height;
    canvas.getContext("2d").drawImage(picture, 0, 0);
    picture.close();
    host.live(page.width, page.height);
  }

  function mouse(e, eventType, clickCount) {
    const at = point(e);
    if (!at) return;
    const button = eventType === "mouseMoved" && e.buttons === 0 ? "none" : ["left", "middle", "right"][Math.max(0, e.button)] || "none";
    input({ type: "input_mouse", eventType, ...at, button, clickCount, modifiers: modifiers(e) });
  }

  function flushText() {
    const text = keys.value.replace(/\r\n?/g, "\n");
    keys.value = "";
    if (text) input(...[...text].map((ch) => ({ type: "input_keyboard", eventType: "char", text: ch === "\n" ? "\r" : ch, key: ch === "\n" ? "Enter" : ch })));
  }

  const key = (eventType, e) => input({ type: "input_keyboard", eventType, key: e.key, code: e.code, windowsVirtualKeyCode: e.keyCode, modifiers: modifiers(e) });
  const typesText = (e) => (e.ctrlKey || e.metaKey ? e.key === "v" : e.key.length === 1);

  canvas.addEventListener("pointerdown", (e) => {
    if (!host.interactive()) return;
    e.preventDefault();
    keys.focus({ preventScroll: true });
    canvas.setPointerCapture(e.pointerId);
    const again = e.timeStamp - press.at < 400 && Math.abs(e.clientX - press.x) < 4 && Math.abs(e.clientY - press.y) < 4;
    Object.assign(press, { at: e.timeStamp, x: e.clientX, y: e.clientY, count: again ? press.count + 1 : 1 });
    mouse(e, "mousePressed", press.count);
  });
  canvas.addEventListener("pointermove", (e) => mouse(e, "mouseMoved", 0));
  canvas.addEventListener("pointerup", (e) => mouse(e, "mouseReleased", press.count));
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const at = point(e);
    if (at) input({ type: "input_mouse", eventType: "mouseWheel", ...at, deltaX: e.deltaX, deltaY: e.deltaY, modifiers: modifiers(e) });
  }, { passive: false });
  keys.addEventListener("keydown", (e) => {
    if (composing || e.isComposing || e.keyCode === 229) return;
    key("keyDown", e);
    if (!typesText(e)) e.preventDefault();
  });
  keys.addEventListener("keyup", (e) => { if (!composing && !e.isComposing && e.keyCode !== 229) key("keyUp", e); });
  keys.addEventListener("compositionstart", () => { composing = true; });
  keys.addEventListener("compositionend", () => { composing = false; flushText(); });
  keys.addEventListener("input", () => { if (!composing) flushText(); });

  return {
    open() { pending = ""; },
    focus() { keys.focus({ preventScroll: true }); },
    receive(chunk) {
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop();
      for (const raw of lines) {
        if (!raw) continue;
        const line = JSON.parse(raw);
        if (line.type === "frame") void draw(line);
        else if (line.type === "url" && typeof line.url === "string" && host.url) host.url(line.url, typeof line.title === "string" ? line.title : "");
        else if (line.type === "tabs" && Array.isArray(line.tabs) && host.tabs) host.tabs(line.tabs);
        else if (line.type === "status") {
          if (typeof line.url === "string" && host.url) host.url(line.url, typeof line.title === "string" ? line.title : "");
          if (Array.isArray(line.tabs) && host.tabs) host.tabs(line.tabs);
        }
        else if (line.type === "cairn" && line.state === "closed") host.ended(window.CAIRN_VIEWER_COPY ? window.CAIRN_VIEWER_COPY.browserClosed : "Browser closed");
        else if (line.type === "cairn" && line.act) {
          const place = typeof line.x === "number" && typeof line.y === "number";
          host.acted({ act: line.act, ...(place ? { x: line.x / page.width, y: line.y / page.height } : {}) });
        }
      }
    },
  };
}
`;
