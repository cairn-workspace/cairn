export const DESKTOP_SCREEN_SCRIPT = String.raw`
function createByteQueue() {
  let chunks = [];
  let held = 0;
  let wake = null;
  return {
    push(chunk) {
      if (chunk.length === 0) return;
      chunks.push(chunk);
      held += chunk.length;
      if (wake) wake();
    },
    async take(size) {
      while (held < size) await new Promise((resolve) => { wake = resolve; });
      wake = null;
      held -= size;
      if (chunks.length > 0 && chunks[0].length >= size) {
        const whole = chunks[0];
        if (whole.length === size) chunks.shift();
        else chunks[0] = whole.subarray(size);
        return whole.subarray(0, size);
      }
      const joined = new Uint8Array(size);
      let filled = 0;
      let used = 0;
      while (filled < size) {
        const next = chunks[used];
        const part = next.subarray(0, size - filled);
        joined.set(part, filled);
        filled += part.length;
        if (part.length === next.length) used += 1;
        else chunks[used] = next.subarray(part.length);
      }
      chunks = chunks.slice(used);
      return joined;
    },
  };
}

const RUN_OUT = {};

function drawZrleTile(bytes, start, into, left, top, wide, high) {
  let at = start;
  const byte = () => {
    if (at >= bytes.length) throw RUN_OUT;
    return bytes[at++];
  };
  const colour = () => {
    if (at + 3 > bytes.length) throw RUN_OUT;
    at += 3;
    return bytes[at - 1] | (bytes[at - 2] << 8) | (bytes[at - 3] << 16) | 0xff000000;
  };
  const run = () => {
    let length = 1;
    let more;
    do {
      more = byte();
      length += more;
    } while (more === 255);
    return length;
  };
  const kind = byte();
  const count = wide * high;
  const put = (index, value) => { into.pixels[(top + ((index / wide) | 0)) * into.width + left + (index % wide)] = value; };
  const colours = kind & 127;
  const palette = Array.from({ length: colours }, colour);
  if (kind === 0) {
    if (at + count * 3 > bytes.length) throw RUN_OUT;
    for (let i = 0; i < count; i++) put(i, colour());
  } else if (kind === 1) {
    for (let i = 0; i < count; i++) put(i, palette[0]);
  } else if (kind <= 16) {
    const bits = kind === 2 ? 1 : kind <= 4 ? 2 : 4;
    for (let y = 0; y < high; y++) {
      let packed = 0;
      let spare = 0;
      for (let x = 0; x < wide; x++) {
        if (spare === 0) { packed = byte(); spare = 8; }
        spare -= bits;
        put(y * wide + x, palette[(packed >> spare) & ((1 << bits) - 1)]);
      }
    }
  } else {
    for (let i = 0; i < count; ) {
      const index = kind === 128 ? 0 : byte();
      const value = kind === 128 ? colour() : palette[index & 127];
      const length = kind === 128 || index & 128 ? run() : 1;
      for (let n = 0; n < length && i < count; n++) put(i++, value);
    }
  }
  return at;
}

function createZrleReader() {
  const inflate = new DecompressionStream("deflate");
  const writer = inflate.writable.getWriter();
  const reader = inflate.readable.getReader();
  let bytes = new Uint8Array(0);
  let at = 0;
  const more = async () => {
    const { value, done } = await reader.read();
    if (done) throw new Error(window.CAIRN_VIEWER_COPY ? window.CAIRN_VIEWER_COPY.streamInterrupted : "Screen stream interrupted");
    const joined = new Uint8Array(bytes.length - at + value.length);
    joined.set(bytes.subarray(at));
    joined.set(value, bytes.length - at);
    bytes = joined;
    at = 0;
  };
  return async (packed, width, height) => {
    writer.write(packed).catch(() => {});
    const pixels = new Uint32Array(width * height);
    for (let top = 0; top < height; top += 64) {
      for (let left = 0; left < width; left += 64) {
        for (;;) {
          try {
            at = drawZrleTile(bytes, at, { pixels, width }, left, top, Math.min(64, width - left), Math.min(64, height - top));
            break;
          } catch (reason) {
            if (reason !== RUN_OUT) throw reason;
            await more();
          }
        }
      }
    }
    return pixels;
  };
}

function createDesktopScreen(host) {
  const canvas = host.canvas;
  const cx = canvas.getContext("2d");
  const text = new TextDecoder();
  const size = { width: 0, height: 0 };
  let incoming = null;
  let buttons = 0;

  const u16 = (b, at) => (b[at] << 8) | b[at + 1];
  const u32 = (b, at) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
  const two = (value) => [(value >> 8) & 255, value & 255];
  const say = (...bytes) => host.send(new Uint8Array(bytes));
  const ask = (changed) => say(3, changed ? 1 : 0, 0, 0, 0, 0, ...two(size.width), ...two(size.height));
  const paint = (pixels, x, y, width, height) => {
    if (width > 0 && height > 0) cx.putImageData(new ImageData(new Uint8ClampedArray(pixels.buffer), width, height), x, y);
  };
  function resize(width, height) {
    Object.assign(size, { width, height });
    canvas.width = Math.max(1, width);
    canvas.height = Math.max(1, height);
  }

  async function greet(take) {
    const version = /RFB\s+\d+\.(\d+)/.exec(text.decode(await take(12)));
    const minor = version ? Number(version[1]) : 8;
    const spoken = minor >= 8 ? 8 : minor >= 7 ? 7 : 3;
    host.send(new TextEncoder().encode("RFB 003.00" + spoken + "\n"));
    const refusal = async () => new Error(text.decode(await take(u32(await take(4), 0))));
    const kinds = spoken === 3 ? [u32(await take(4), 0)] : Array.from(await take((await take(1))[0]));
    if (kinds.length === 0 || kinds[0] === 0) throw await refusal();
    if (!kinds.includes(1)) {
      const c = window.CAIRN_VIEWER_COPY;
      throw new Error((c ? c.extraAuthPrefix : "Remote requires extra authentication (") + kinds.join(c ? c.extraAuthSep : ", ") + (c ? c.extraAuthSuffix : ")"));
    }
    if (spoken > 3) say(1);
    if (spoken === 8 && u32(await take(4), 0) !== 0) throw await refusal();
    say(1);
    const hello = await take(24);
    await take(u32(hello, 20));
    resize(u16(hello, 0), u16(hello, 2));
    say(0, 0, 0, 0, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0);
    const encodings = [16, 1, 0, -223];
    say(2, 0, ...two(encodings.length), ...encodings.flatMap((e) => [(e >> 24) & 255, (e >> 16) & 255, (e >> 8) & 255, e & 255]));
  }

  async function update(take, unpack) {
    const rects = u16(await take(3), 1);
    ask(true);
    for (let i = 0; i < rects; i++) {
      const head = await take(12);
      const [x, y, width, height] = [0, 2, 4, 6].map((at) => u16(head, at));
      const encoding = u32(head, 8) | 0;
      if (encoding === 16) {
        const packed = await take(u32(await take(4), 0));
        paint(await unpack(packed, width, height), x, y, width, height);
      } else if (encoding === 0) {
        const raw = await take(width * height * 4);
        const pixels = new Uint32Array(width * height);
        for (let p = 0, at = 0; p < pixels.length; p++, at += 4) pixels[p] = raw[at + 2] | (raw[at + 1] << 8) | (raw[at] << 16) | 0xff000000;
        paint(pixels, x, y, width, height);
      } else if (encoding === 1) {
        const from = await take(4);
        cx.putImageData(cx.getImageData(u16(from, 0), u16(from, 2), width, height), x, y);
      } else if (encoding === -223) {
        resize(width, height);
        ask(false);
      } else {
        const c = window.CAIRN_VIEWER_COPY;
        throw new Error((c ? c.unsupportedEncodingPrefix : "Unsupported video encoding (") + encoding + (c ? c.unsupportedEncodingSuffix : ")"));
      }
    }
    host.live(size.width, size.height);
  }

  async function follow(take) {
    await greet(take);
    const unpack = createZrleReader();
    ask(false);
    for (;;) {
      const kind = (await take(1))[0];
      if (kind === 0) await update(take, unpack);
      else if (kind === 1) await take(u16(await take(5), 3) * 6);
      else if (kind === 3) await take(u32(await take(7), 3));
      else if (kind !== 2) {
        const c = window.CAIRN_VIEWER_COPY;
        throw new Error((c ? c.unknownRfbPrefix : "Unknown RFB message (") + kind + (c ? c.unknownRfbSuffix : ")"));
      }
    }
  }

  function point(mask, e) {
    if (!host.interactive()) return;
    const box = canvas.getBoundingClientRect();
    const along = (at, from, length, count) => Math.max(0, Math.min(count - 1, Math.round(((at - from) / Math.max(1, length)) * count)));
    say(5, mask, ...two(along(e.clientX, box.left, box.width, size.width)), ...two(along(e.clientY, box.top, box.height, size.height)));
  }
  const NAMED = { Enter: 0xff0d, Backspace: 0xff08, Tab: 0xff09, Escape: 0xff1b, ArrowLeft: 0xff51, ArrowUp: 0xff52, ArrowRight: 0xff53, ArrowDown: 0xff54, Delete: 0xffff };
  canvas.addEventListener("mousemove", (e) => point(buttons, e));
  canvas.addEventListener("mousedown", (e) => { buttons |= 1 << e.button; point(buttons, e); });
  canvas.addEventListener("mouseup", (e) => { buttons &= ~(1 << e.button); point(buttons, e); });
  canvas.addEventListener("wheel", (e) => {
    point(buttons | (e.deltaY < 0 ? 8 : 16), e);
    point(buttons, e);
  }, { passive: true });
  canvas.addEventListener("keydown", (e) => {
    if (!host.interactive()) return;
    const key = NAMED[e.key] || (e.key.length === 1 ? e.key.charCodeAt(0) : 0);
    if (!key) return;
    e.preventDefault();
    for (const down of [1, 0]) say(4, down, 0, 0, 0, 0, ...two(key));
  });


  const keysEl = document.getElementById("keys");
  const touchKeysEl = document.getElementById("touch-keys");
  const kbToggleEl = document.getElementById("kb-toggle");
  const zoomResetEl = document.getElementById("zoom-reset");
  const zoom = { scale: 1, tx: 0, ty: 0 };
  let stickyCtrl = false;
  let touchState = null;

  function applyZoom() {
    if (zoom.scale <= 1.001) { zoom.scale = 1; zoom.tx = 0; zoom.ty = 0; canvas.style.transform = ""; return; }
    const maxTx = ((zoom.scale - 1) * window.innerWidth) / 2;
    const maxTy = ((zoom.scale - 1) * window.innerHeight) / 2;
    zoom.tx = Math.max(-maxTx, Math.min(maxTx, zoom.tx));
    zoom.ty = Math.max(-maxTy, Math.min(maxTy, zoom.ty));
    canvas.style.transform = "translate(" + zoom.tx.toFixed(1) + "px," + zoom.ty.toFixed(1) + "px) scale(" + zoom.scale.toFixed(3) + ")";
  }

  function sendKeysym(key) {
    if (!host.interactive() || !key) return;
    if (stickyCtrl) say(4, 1, 0, 0, 0, 0, ...two(0xffe3));
    for (const down of [1, 0]) say(4, down, 0, 0, 0, 0, ...two(key));
    if (stickyCtrl) {
      say(4, 0, 0, 0, 0, 0, ...two(0xffe3));
      stickyCtrl = false;
      const ctrlBtn = touchKeysEl && touchKeysEl.querySelector("[data-key=Control]");
      if (ctrlBtn) ctrlBtn.classList.remove("active");
    }
  }

  if (keysEl) {
    keysEl.addEventListener("input", () => {
      const text = keysEl.value; keysEl.value = "";
      if (!host.interactive() || !text) return;
      for (const ch of text) sendKeysym(ch.charCodeAt(0));
    });
    keysEl.addEventListener("keydown", (e) => {
      if (!host.interactive()) return;
      const key = NAMED[e.key];
      if (!key) return;
      e.preventDefault(); sendKeysym(key);
    });
  }

  if (touchKeysEl) {
    touchKeysEl.addEventListener("click", (e) => {
      const btn = e.target && e.target.closest ? e.target.closest("button") : null;
      if (!btn) return;
      if (btn === kbToggleEl && keysEl) { keysEl.focus(); return; }
      if (btn === zoomResetEl) { zoom.scale = 1; applyZoom(); return; }
      const id = btn.getAttribute("data-key");
      if (id === "Control") { stickyCtrl = !stickyCtrl; btn.classList.toggle("active", stickyCtrl); return; }
      if (id && NAMED[id]) sendKeysym(NAMED[id]);
    });
  }

  const dist2 = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  canvas.addEventListener("touchstart", (e) => {
    if (e.touches.length === 1) {
      const t = e.touches[0];
      touchState = { kind: "one", x0: t.clientX, y0: t.clientY, lastX: t.clientX, lastY: t.clientY, at: Date.now(), moved: 0, dragging: false };
    } else if (e.touches.length === 2) {
      const [a, b] = [e.touches[0], e.touches[1]];
      touchState = { kind: "two", dist0: Math.max(1, dist2(a, b)), scale0: zoom.scale, midY: (a.clientY + b.clientY) / 2 };
    }
  }, { passive: true });

  canvas.addEventListener("touchmove", (e) => {
    if (!touchState) return;
    if (touchState.kind === "one" && e.touches.length === 1) {
      const t = e.touches[0];
      const dx = t.clientX - touchState.lastX, dy = t.clientY - touchState.lastY;
      touchState.moved = Math.max(touchState.moved, Math.hypot(t.clientX - touchState.x0, t.clientY - touchState.y0));
      touchState.lastX = t.clientX; touchState.lastY = t.clientY;
      if (zoom.scale > 1.001) { e.preventDefault(); zoom.tx += dx; zoom.ty += dy; applyZoom(); }
      else if (host.interactive() && touchState.moved > 12) {
        e.preventDefault();
        if (!touchState.dragging) { touchState.dragging = true; point(1, { clientX: touchState.x0, clientY: touchState.y0 }); }
        point(1, t);
      }
    } else if (touchState.kind === "two" && e.touches.length === 2) {
      e.preventDefault();
      const [a, b] = [e.touches[0], e.touches[1]];
      const ratio = dist2(a, b) / touchState.dist0, midY = (a.clientY + b.clientY) / 2;
      if (Math.abs(ratio - 1) >= 0.06) { zoom.scale = Math.max(1, Math.min(4, touchState.scale0 * ratio)); applyZoom(); }
      else if (host.interactive() && Math.abs(midY - touchState.midY) >= 18) {
        const dir = midY < touchState.midY ? 16 : 8;
        point(dir, { clientX: (a.clientX + b.clientX) / 2, clientY: midY });
        point(0, { clientX: (a.clientX + b.clientX) / 2, clientY: midY });
        touchState.midY = midY;
      }
    }
  }, { passive: false });

  canvas.addEventListener("touchend", () => {
    if (!touchState) return;
    const st = touchState; touchState = null;
    if (st.kind !== "one" || !host.interactive()) return;
    if (st.dragging) point(0, { clientX: st.lastX, clientY: st.lastY });
    else if (st.moved <= 12) {
      const btnMask = Date.now() - st.at >= 450 ? 4 : 1;
      point(btnMask, { clientX: st.x0, clientY: st.y0 });
      point(0, { clientX: st.x0, clientY: st.y0 });
    }
  }, { passive: true });
  canvas.addEventListener("touchcancel", () => { touchState = null; }, { passive: true });

  return {
    open() {
      buttons = 0;
      const mine = (incoming = createByteQueue());
      follow(mine.take).catch((reason) => { if (incoming === mine) host.failed(reason.message); });
    },
    focus() { canvas.focus(); },
    receive(chunk) { incoming.push(new Uint8Array(chunk)); },
  };
}
`;
