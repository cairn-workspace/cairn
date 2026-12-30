import type { ArtifactNoteAnchor } from "../../../../packages/shared/src/protocol/artifact-note";

const ANNOTATE = "cairn:annotate";

export interface PageRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function hostRectForViewport(
  rect: PageRect,
  viewport?: { scale?: number; offsetLeft?: number; offsetTop?: number } | null,
): PageRect {
  const s = viewport && typeof viewport.scale === "number" && viewport.scale > 0 ? viewport.scale : 1;
  const ox = viewport && typeof viewport.offsetLeft === "number" ? viewport.offsetLeft : 0;
  const oy = viewport && typeof viewport.offsetTop === "number" ? viewport.offsetTop : 0;
  return {
    x: (rect.x - ox) * s,
    y: (rect.y - oy) * s,
    width: rect.width * s,
    height: rect.height * s,
  };
}

export interface PagePin {
  id: string;
  n: number;
  status: "draft" | "sent" | "handled";
  body: string;
  anchor: ArtifactNoteAnchor;
}

export interface PageAnnotationState {
  on: boolean;
  next: number;
  picking: string | null;
  editing: string | null;
  reveal: string | null;
  pins: PagePin[];
  words: { roles: Record<string, string>; block: string; sent: string; handled: string; draft?: string; editHint?: string };
}

export type PageAnnotationEvent =
  | { kind: "ready"; generation?: number }
  | { kind: "failed"; reason: string; generation?: number }
  | { kind: "pick"; id: string; anchor: ArtifactNoteAnchor; rect: PageRect }
  | { kind: "crop"; id: string; dataUrl: string }
  | { kind: "open"; id: string; rect: PageRect }
  | { kind: "moved"; rect: PageRect }
  | { kind: "leave" };

export const ANNOTATION_HANDSHAKE_TIMEOUT_MS = 2_500;

export function annotationStateMessage(state: PageAnnotationState): string {
  return JSON.stringify({ type: ANNOTATE, state });
}

export function annotationHandshakeMessage(generation: number): string {
  return JSON.stringify({ type: ANNOTATE, kind: "probe", generation });
}

const numbers = (value: unknown, keys: readonly string[]): value is Record<string, number> =>
  typeof value === "object" && value !== null && keys.every((key) => Number.isFinite((value as Record<string, unknown>)[key]));

function pageRectOf(value: unknown): PageRect | null {
  if (!numbers(value, ["x", "y", "width", "height"])) return null;
  const { x, y, width, height } = value;
  if (x === undefined || y === undefined || width === undefined || height === undefined) return null;
  return { x, y, width, height };
}

const PNG = "data:image/png;base64,";
const MAX_CROP_CHARS = 12_000_000;
const text = (value: unknown, max: number) => (typeof value === "string" ? value.slice(0, max) : "");
const fraction = (value: number) => Math.min(1, Math.max(0, value));

function anchorOf(value: unknown): ArtifactNoteAnchor | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (raw.kind === "point" && numbers(raw, ["x", "y"])) return { kind: "point", x: fraction(raw.x), y: fraction(raw.y) };
  if (raw.kind === "region" && numbers(raw, ["x", "y", "width", "height"]) && raw.width > 0 && raw.height > 0)
    return { kind: "region", x: fraction(raw.x), y: fraction(raw.y), width: fraction(raw.width), height: fraction(raw.height) };
  if (raw.kind !== "element" || typeof raw.selector !== "string" || raw.selector === "") return null;
  return {
    kind: "element",
    selector: text(raw.selector, 2000),
    elementId: text(raw.elementId, 200),
    label: text(raw.label, 64),
    name: text(raw.name, 200),
    text: text(raw.text, 400),
    state: Array.isArray(raw.state) ? raw.state.slice(0, 8).map((line) => text(line, 200)) : [],
  };
}

export function annotationEvent(data: string): PageAnnotationEvent | null {
  let raw: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(data);
    if (typeof parsed !== "object" || parsed === null) return null;
    raw = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (raw.type !== ANNOTATE) return null;
  const generation = typeof raw.generation === "number" && Number.isInteger(raw.generation) && raw.generation >= 0 ? raw.generation : undefined;
  if (raw.kind === "ready") return generation === undefined ? { kind: "ready" } : { kind: "ready", generation };
  if (raw.kind === "failed") {
    const reason = text(raw.reason, 80) || "init";
    return generation === undefined ? { kind: "failed", reason } : { kind: "failed", reason, generation };
  }
  if (raw.kind === "leave") return { kind: "leave" };
  const rect = pageRectOf(raw.rect);
  if (raw.kind === "moved" && rect) return { kind: "moved", rect };
  if (typeof raw.id !== "string") return null;
  if (raw.kind === "open" && rect) return { kind: "open", id: raw.id, rect };
  if (raw.kind === "crop" && typeof raw.dataUrl === "string" && raw.dataUrl.startsWith(PNG) && raw.dataUrl.length < MAX_CROP_CHARS)
    return { kind: "crop", id: raw.id, dataUrl: raw.dataUrl };
  const anchor = anchorOf(raw.anchor);
  return raw.kind === "pick" && rect && anchor ? { kind: "pick", id: raw.id, anchor, rect } : null;
}

export function picturePage(dataUrl: string): string {
  return `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;height:100%;overflow:hidden;background:transparent}img{display:block;width:100vw;height:100vh;-webkit-user-drag:none;user-select:none}</style><img data-cairn-picture src="${dataUrl}">`;
}

const LAYER_STYLE = `
:host{all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important}
*{box-sizing:border-box}
.box{position:fixed;border-radius:8px;background:rgba(37,99,235,.075);border:1.5px solid #2563eb;box-shadow:0 0 0 1px rgba(255,255,255,.88),0 0 0 4px rgba(37,99,235,.14),0 8px 24px rgba(15,23,42,.08);transition:left .14s cubic-bezier(.22,1,.36,1),top .14s cubic-bezier(.22,1,.36,1),width .14s cubic-bezier(.22,1,.36,1),height .14s cubic-bezier(.22,1,.36,1),opacity .14s ease}
.box.still{transition:none}
.box.pinned{background:rgba(37,99,235,.055);border:1.5px dashed rgba(37,99,235,.72);box-shadow:0 0 0 1px rgba(255,255,255,.78),0 0 0 4px rgba(37,99,235,.1)}
.tag{position:fixed;display:inline-flex;align-items:center;gap:6px;max-width:290px;padding:4px 10px 4px 5px;border-radius:999px;background:rgba(17,24,39,.9);color:#fff;border:1px solid rgba(255,255,255,.14);box-shadow:0 6px 18px rgba(15,23,42,.22),0 1px 2px rgba(15,23,42,.12);-webkit-backdrop-filter:blur(12px) saturate(1.6);backdrop-filter:blur(12px) saturate(1.6);font:500 12px/16px -apple-system,"PingFang SC","Segoe UI","Microsoft YaHei UI",sans-serif}
.tag-role{display:inline-flex;align-items:center;padding:1.5px 7px;border-radius:999px;background:rgba(59,130,246,.28);color:#bfdbfe;font-size:11px;font-weight:600;letter-spacing:.01em;white-space:nowrap}
.tag-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:rgba(255,255,255,.94)}
.tip{position:fixed;width:256px;max-width:calc(100vw - 16px);padding:10px 12px;border-radius:13px;background:rgba(255,255,255,.96);color:#0f172a;border:1px solid rgba(15,23,42,.09);box-shadow:0 16px 38px rgba(15,23,42,.16),0 4px 12px rgba(15,23,42,.08),inset 0 1px 0 rgba(255,255,255,.85);-webkit-backdrop-filter:blur(18px) saturate(1.8);backdrop-filter:blur(18px) saturate(1.8);font:400 13px/1.45 -apple-system,"PingFang SC","Segoe UI","Microsoft YaHei UI",sans-serif;overflow-wrap:anywhere}
.tip-head{display:flex;align-items:center;gap:6px;margin-bottom:6px}
.tip-badge{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;border-radius:999px;background:linear-gradient(180deg,#3b82f6 0%,#2563eb 100%);color:#fff;font:600 11px/18px -apple-system,"Segoe UI",sans-serif;font-variant-numeric:tabular-nums;flex-shrink:0}
.tip-badge.sent{background:linear-gradient(180deg,#64748b 0%,#475569 100%)}
.tip-badge.handled{background:linear-gradient(180deg,#10b981 0%,#059669 100%)}
.tip-badge svg{width:11px;height:11px;fill:none;stroke:#fff;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round}
.tip-meta{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;font-weight:500;color:#64748b}
.tip-status{flex-shrink:0;padding:1.5px 6px;border-radius:999px;font-size:10.5px;font-weight:600;line-height:14px;background:rgba(37,99,235,.1);color:#1d4ed8}
.tip-status.sent{background:rgba(100,116,139,.14);color:#475569}
.tip-status.handled{background:rgba(16,185,129,.14);color:#047857}
.tip-body{font-size:13px;line-height:1.45;color:#0f172a;white-space:pre-wrap}
.tip-foot{margin-top:7px;padding-top:6px;border-top:1px solid rgba(15,23,42,.07);font-size:11px;color:#64748b}
@media(prefers-color-scheme:dark){
  .tip{background:rgba(28,28,32,.95);color:#f4f4f5;border-color:rgba(255,255,255,.14);box-shadow:0 18px 40px rgba(0,0,0,.44),0 4px 12px rgba(0,0,0,.28),inset 0 1px 0 rgba(255,255,255,.08)}
  .tip-meta,.tip-foot{color:#a1a1aa}
  .tip-body{color:#f4f4f5}
  .tip-foot{border-top-color:rgba(255,255,255,.1)}
  .tip-status{background:rgba(59,130,246,.22);color:#93c5fd}
  .tip-status.sent{background:rgba(148,163,184,.2);color:#cbd5e1}
  .tip-status.handled{background:rgba(16,185,129,.22);color:#6ee7b7}
}
.pin{position:fixed;display:flex;align-items:center;justify-content:center;width:28px;height:28px;margin:-26px 0 0 -3px;border-radius:14px 14px 14px 3px;background:linear-gradient(180deg,#3b82f6 0%,#2563eb 100%);color:#fff;font:600 12px/1 -apple-system,"Segoe UI",sans-serif;font-variant-numeric:tabular-nums;border:1.5px solid rgba(255,255,255,.92);box-shadow:0 1px 2px rgba(15,23,42,.18),0 6px 14px rgba(37,99,235,.32),inset 0 1px 0 rgba(255,255,255,.32);pointer-events:auto;cursor:default;transition:transform .16s cubic-bezier(.22,1,.36,1),box-shadow .16s ease}
.pin.draft{cursor:pointer}
.pin.sent{background:linear-gradient(180deg,#64748b 0%,#475569 100%);box-shadow:0 1px 2px rgba(15,23,42,.2),0 5px 12px rgba(15,23,42,.22),inset 0 1px 0 rgba(255,255,255,.24)}
.pin.handled{background:linear-gradient(180deg,#10b981 0%,#059669 100%);box-shadow:0 1px 2px rgba(15,23,42,.18),0 5px 14px rgba(16,185,129,.28),inset 0 1px 0 rgba(255,255,255,.28)}
.pin.active{box-shadow:0 0 0 2px #fff,0 0 0 6px rgba(37,99,235,.26),0 8px 18px rgba(37,99,235,.34)}
.pin:hover{transform:translateY(-2px) scale(1.08)}
.pin svg{display:block;width:14px;height:14px;fill:none;stroke:#fff;stroke-width:2.3;stroke-linecap:round;stroke-linejoin:round}
@media(prefers-reduced-motion:reduce){.box,.pin{transition:none}.pin:hover{transform:none}}
@media(prefers-reduced-motion:no-preference){.pin.new{animation:pop .22s cubic-bezier(.2,.9,.3,1.2)}@keyframes pop{from{transform:scale(.45) translateY(4px);opacity:0}}}
`;

export const ANNOTATE_LAYER = `(function(){
  var T = ${JSON.stringify(ANNOTATE)};
  function say(message){ message.type = T; try { window.nsh.postMessage(JSON.stringify(message)); } catch (_) {} }
  if (window.__cairnAnnotate) { say({ kind: 'ready' }); return; }
  if (window.__cairnAnnotateFailed) { say({ kind: 'failed', reason: window.__cairnAnnotateFailed }); return; }
  var st = { on: false, picking: null, editing: null, reveal: null, pins: [], words: { roles: {}, block: '', sent: '', handled: '' } };
  var picture, host, root, style, stage;
  var hover = null, picks = {}, placed = {}, pageState = [], held = false, drag = null, tipFor = null, seen = {}, seq = 0, waiting = false, again = false, scrolled = false;
  try {
    if (!document || !document.documentElement) throw new Error('missing-root');
    picture = document.querySelector('img[data-cairn-picture]');
    host = document.createElement('cairn-annotate');
    if (typeof host.attachShadow !== 'function') throw new Error('no-shadow-dom');
    root = host.attachShadow({ mode: 'open' });
    style = document.createElement('style');
    style.textContent = ${JSON.stringify(LAYER_STYLE)};
    root.appendChild(style);
    stage = document.createElement('div');
    root.appendChild(stage);
    document.documentElement.appendChild(host);
    window.__cairnAnnotate = true;
  } catch (err) {
    var reason = err && err.name ? String(err.name) : 'init';
    window.__cairnAnnotateFailed = reason;
    say({ kind: 'failed', reason: reason });
    return;
  }
  function active(){ return st.on && !held; }
  function rectOf(r){ var vv = window.visualViewport; var s = vv && typeof vv.scale === 'number' && vv.scale > 0 ? vv.scale : 1; var ox = vv && typeof vv.offsetLeft === 'number' ? vv.offsetLeft : 0; var oy = vv && typeof vv.offsetTop === 'number' ? vv.offsetTop : 0; return { x: (r.x - ox) * s, y: (r.y - oy) * s, width: r.width * s, height: r.height * s }; }
  function pictureRect(a){
    var r = picture.getBoundingClientRect();
    return { x: r.x + a.x * r.width, y: r.y + a.y * r.height, width: (a.width || 0) * r.width, height: (a.height || 0) * r.height };
  }
  function partsOf(t){
    var role = st.words.roles[t.label] || st.words.block;
    var name = t.name || (t.text || '').slice(0, 24);
    return { role: role, name: name };
  }
  function phrase(t){
    var parts = partsOf(t);
    return parts.name ? parts.role + ' · ' + parts.name : parts.role;
  }
  function putTag(t){
    var parts = partsOf(t);
    var el = put('tag', '');
    var role = document.createElement('span');
    role.className = 'tag-role';
    role.textContent = parts.role;
    el.appendChild(role);
    if (parts.name) {
      var name = document.createElement('span');
      name.className = 'tag-name';
      name.textContent = parts.name;
      el.appendChild(name);
    }
    return el;
  }
  function putTip(pin){
    var tip = put('tip', '');
    var head = document.createElement('div');
    head.className = 'tip-head';
    var badge = document.createElement('span');
    badge.className = 'tip-badge ' + pin.status;
    if (pin.status === 'handled') badge.innerHTML = '<svg viewBox="0 0 16 16"><path d="m3 8.5 3.5 3.5 6.5-7.5"/></svg>';
    else badge.textContent = String(pin.n);
    head.appendChild(badge);
    var meta = document.createElement('span');
    meta.className = 'tip-meta';
    meta.textContent = pin.anchor && pin.anchor.kind === 'element' ? phrase(pin.anchor) : '';
    head.appendChild(meta);
    var statusLabel = pin.status === 'draft' ? (st.words.draft || '') : (st.words[pin.status] || '');
    if (statusLabel) {
      var chip = document.createElement('span');
      chip.className = 'tip-status ' + pin.status;
      chip.textContent = statusLabel;
      head.appendChild(chip);
    }
    tip.appendChild(head);
    var body = document.createElement('div');
    body.className = 'tip-body';
    body.textContent = pin.body;
    tip.appendChild(body);
    if (pin.status === 'draft' && st.words.editHint) {
      var foot = document.createElement('div');
      foot.className = 'tip-foot';
      foot.textContent = st.words.editHint;
      tip.appendChild(foot);
    }
    return tip;
  }
  function put(cls, text){
    var el = document.createElement('div');
    el.className = cls;
    if (text) el.textContent = text;
    stage.appendChild(el);
    return el;
  }
  function at(el, r){ el.style.left = r.x + 'px'; el.style.top = r.y + 'px'; if (r.width !== undefined) { el.style.width = r.width + 'px'; el.style.height = r.height + 'px'; } }
  function grown(r){ return { x: r.x - 3, y: r.y - 3, width: r.width + 6, height: r.height + 6 }; }
  function within(el, x, y){
    el.style.left = Math.max(6, Math.min(x, innerWidth - el.offsetWidth - 6)) + 'px';
    el.style.top = Math.max(6, Math.min(y, innerHeight - el.offsetHeight - 6)) + 'px';
  }
  function corner(r, a){
    if (a.kind === 'point') return { x: Math.max(8, Math.min(r.x, innerWidth - 30)), y: Math.max(30, Math.min(r.y, innerHeight - 8)) };
    return { x: Math.max(8, Math.min(r.x + r.width - 8, innerWidth - 30)), y: Math.max(30, Math.min(r.y + 8, innerHeight - 8)) };
  }
  function shown(pin){
    var need = pin.anchor.kind === 'element' ? (pin.anchor.state || [])[0] : undefined;
    if (need !== undefined && pageState.indexOf(need) < 0) return null;
    return placed[pin.id] || null;
  }
  function visible(pin){ return st.on || pin.status !== 'draft'; }

  var outline = null;
  function draw(){
    var keep = outline;
    stage.textContent = '';
    outline = null;
    var focus = null, target = null, pinnedFocus = false;
    var pick = st.picking && picks[st.picking];
    var edited = st.editing && st.pins.filter(function(p){ return p.id === st.editing; })[0];
    var hoveredPin = !pick && !edited && tipFor ? st.pins.filter(function(p){ return p.id === tipFor && visible(p); })[0] : null;
    if (pick) focus = pick.anchor.kind === 'point' ? null : pick.rect;
    else if (edited) focus = edited.anchor.kind === 'point' ? null : shown(edited);
    else if (drag && drag.rect) focus = drag.rect;
    else if (hoveredPin && hoveredPin.anchor.kind !== 'point') { focus = shown(hoveredPin); pinnedFocus = Boolean(focus); }
    else if (active() && hover) { focus = hover.position; target = hover; }
    if (focus) {
      outline = keep || document.createElement('div');
      outline.className = 'box' + (pinnedFocus ? ' pinned' : '') + (keep && !drag && !pick && !edited && !pinnedFocus ? '' : ' still');
      stage.appendChild(outline);
      at(outline, grown(focus));
      if (target) { var t = putTag(target); within(t, focus.x - 3, focus.y > 42 ? focus.y - 36 : focus.y + focus.height + 10); }
    }
    st.pins.forEach(function(pin){
      if (!visible(pin)) return;
      var r = shown(pin);
      if (!r) return;
      var c = corner(r, pin.anchor);
      if (c.y < -12 || c.y > innerHeight + 12) return;
      var el = put('pin ' + pin.status + (seen[pin.id] ? '' : ' new') + (st.editing === pin.id ? ' active' : ''));
      seen[pin.id] = true;
      if (pin.status === 'handled') el.innerHTML = '<svg viewBox="0 0 16 16"><path d="m3 8.500 3.500 3.500 6.500-7.500"/></svg>';
      else el.textContent = pin.n;
      el.setAttribute('data-pin', pin.id);
      el.style.left = c.x + 'px';
      el.style.top = c.y + 'px';
      if (tipFor === pin.id && !st.picking && !st.editing) {
        var tip = putTip(pin);
        within(tip, c.x - 10, c.y + 10);
      }
    });
    if (pick) {
      var p = corner(pick.rect, pick.anchor);
      var n = put('pin draft active', String(st.next || ''));
      n.style.left = p.x + 'px';
      n.style.top = p.y + 'px';
    }
  }
  var locatePending = false;
  function runLocate(){
    if (!st.on && st.pins.length === 0) {
      placed = {};
      draw();
      return;
    }
    if (picture) {
      st.pins.forEach(function(pin){ placed[pin.id] = pin.anchor.kind === 'element' ? null : pictureRect(pin.anchor); });
      Object.keys(picks).forEach(function(id){ picks[id].rect = pictureRect(picks[id].anchor); });
      settle();
      return;
    }
    if (waiting) { again = true; return; }
    waiting = true;
    var items = st.pins.concat(Object.keys(picks).map(function(id){ return { id: id, anchor: picks[id].anchor }; }))
      .filter(function(p){ return p.anchor.kind === 'element'; })
      .map(function(p){ return { id: p.id, selector: p.anchor.selector, elementId: p.anchor.elementId, label: p.anchor.label, text: p.anchor.text }; });
    window.postMessage({ type: 'od:comment-locate', requestId: T, items: items }, '*');
  }
  function locate(){
    if (!st.on && st.pins.length === 0) return;
    if (locatePending) return;
    locatePending = true;
    requestAnimationFrame(function(){
      locatePending = false;
      runLocate();
    });
  }
  function settle(){
    if (st.reveal && placed[st.reveal]) {
      var r = placed[st.reveal];
      var id = st.reveal;
      if (!picture && !scrolled && (r.y < 40 || r.y + r.height > innerHeight - 80)) {
        scrolled = true;
        window.scrollBy(0, r.y - innerHeight / 3);
        requestAnimationFrame(runLocate);
        return;
      }
      st.reveal = null;
      scrolled = false;
      say({ kind: 'open', id: id, rect: rectOf(r) });
    }
    var spot = st.picking ? picks[st.picking] && picks[st.picking].rect : st.editing ? placed[st.editing] : null;
    if (spot) say({ kind: 'moved', rect: rectOf(spot) });
    draw();
  }
  function bridge(){ if (!picture) window.postMessage({ type: 'od:comment-mode', enabled: active() }, '*'); }

  function canvasOf(source, sw, sh, box, mark, dpr, ground){
    var w = Math.min(sw, box.width), h = Math.min(sh, box.height);
    var x = Math.min(Math.max(0, box.x), sw - w), y = Math.min(Math.max(0, box.y), sh - h);
    var fit = Math.min(1, 1400 / (w * dpr));
    var c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * dpr * fit));
    c.height = Math.max(1, Math.round(h * dpr * fit));
    var g = c.getContext('2d');
    var k = dpr * fit;
    if (ground) { g.fillStyle = ground; g.fillRect(0, 0, c.width, c.height); }
    g.drawImage(source, x * dpr, y * dpr, w * dpr, h * dpr, 0, 0, c.width, c.height);
    var line = Math.max(2, c.width / 260);
    if (mark.width) {
      g.fillStyle = 'rgba(37,99,235,.08)';
      g.beginPath();
      g.roundRect((mark.x - x) * k, (mark.y - y) * k, mark.width * k, mark.height * k, line * 2);
      g.fill();
    }
    [[line * 2.4, '#fff'], [line * 1.15, '#2563eb']].forEach(function(s){
      g.lineWidth = s[0]; g.strokeStyle = s[1]; g.beginPath();
      if (mark.width) g.roundRect((mark.x - x) * k, (mark.y - y) * k, mark.width * k, mark.height * k, line * 2);
      else g.arc((mark.x - x) * k, (mark.y - y) * k, line * 5, 0, Math.PI * 2);
      g.stroke();
    });
    return c.toDataURL('image/png');
  }
  function around(mark, least, w, h){
    var pad = Math.max(24, Math.min(160, Math.max(mark.width, mark.height) * 0.3));
    var width = Math.min(w, Math.max(least, mark.width + pad * 2)), height = Math.min(h, Math.max(least * 0.62, mark.height + pad * 2));
    return { x: mark.x + mark.width / 2 - width / 2, y: mark.y + mark.height / 2 - height / 2, width: width, height: height };
  }
  function card(anchor){
    var c = document.createElement('canvas');
    c.width = 720; c.height = 240;
    var g = c.getContext('2d');
    g.fillStyle = '#f2f2f3'; g.fillRect(0, 0, 720, 240);
    g.fillStyle = '#1d1d1f'; g.font = '600 34px -apple-system,"PingFang SC","Segoe UI",sans-serif'; g.textBaseline = 'middle';
    g.fillText(phrase(anchor), 40, 120, 640);
    return c.toDataURL('image/png');
  }
  function crop(id, anchor, rect){
    if (picture) {
      var w = picture.naturalWidth, h = picture.naturalHeight;
      var mark = { x: anchor.x * w, y: anchor.y * h, width: (anchor.width || 0) * w, height: (anchor.height || 0) * h };
      say({ kind: 'crop', id: id, dataUrl: canvasOf(picture, w, h, around(mark, Math.max(320, w * 0.4), w, h), mark, 1) });
      return;
    }
    var vw = innerWidth, vh = innerHeight;
    window.__odCaptureSnapshot({}).then(function(shot){
      var img = new Image();
      img.src = shot.dataUrl;
      return img.decode().then(function(){
        return canvasOf(img, vw, vh, around(rect, 320, vw, vh), rect, shot.w / vw);
      });
    }).catch(function(){ return card(anchor); }).then(function(dataUrl){ say({ kind: 'crop', id: id, dataUrl: dataUrl }); });
  }
  function pick(anchor, rect){
    seq += 1;
    var id = 'pick-' + seq;
    picks = {};
    picks[id] = { anchor: anchor, rect: rect };
    say({ kind: 'pick', id: id, anchor: anchor, rect: rectOf(rect) });
    setTimeout(function(){ crop(id, anchor, rect); }, 0);
  }

  function pinUnder(ev){
    if (ev.target !== host) return null;
    var path = ev.composedPath();
    for (var i = 0; i < path.length; i++) if (path[i].getAttribute && path[i].getAttribute('data-pin')) return path[i].getAttribute('data-pin');
    return null;
  }
  function stop(ev){ ev.preventDefault(); ev.stopImmediatePropagation(); }
  ['pointerdown', 'mousedown', 'mouseup', 'pointerup'].forEach(function(type){
    window.addEventListener(type, function(ev){
      if (ev.target === host) return stop(ev);
      if (!picture || !active()) return;
      stop(ev);
      if (type === 'pointerdown') { drag = { x: ev.clientX, y: ev.clientY, rect: null }; picture.setPointerCapture(ev.pointerId); }
      if (type === 'pointerup' && drag) {
        var r = picture.getBoundingClientRect(), d = drag;
        drag = null;
        var big = d.rect && d.rect.width > 8 && d.rect.height > 8;
        var a = big
          ? { kind: 'region', x: (d.rect.x - r.x) / r.width, y: (d.rect.y - r.y) / r.height, width: d.rect.width / r.width, height: d.rect.height / r.height }
          : { kind: 'point', x: (d.x - r.x) / r.width, y: (d.y - r.y) / r.height };
        pick(a, pictureRect(a));
        draw();
      }
    }, true);
  });
  window.addEventListener('click', function(ev){
    var id = pinUnder(ev);
    if (ev.target === host) {
      stop(ev);
      var pin = st.pins.filter(function(p){ return p.id === id; })[0];
      if (pin && pin.status === 'draft' && placed[id]) say({ kind: 'open', id: id, rect: rectOf(placed[id]) });
      return;
    }
    if (picture && active()) stop(ev);
  }, true);
  window.addEventListener('mousemove', function(ev){
    var id = pinUnder(ev);
    if (id !== tipFor) { tipFor = id; draw(); }
    if (ev.target === host) { ev.stopImmediatePropagation(); if (hover) { hover = null; draw(); } }
  }, true);
  window.addEventListener('pointermove', function(ev){
    if (!drag) return;
    var r = picture.getBoundingClientRect();
    var x = Math.max(r.left, Math.min(r.right, ev.clientX)), y = Math.max(r.top, Math.min(r.bottom, ev.clientY));
    drag.rect = { x: Math.min(x, drag.x), y: Math.min(y, drag.y), width: Math.abs(x - drag.x), height: Math.abs(y - drag.y) };
    draw();
  }, true);
  document.addEventListener('mouseleave', function(){ hover = null; tipFor = null; draw(); });
  function typing(ev){ return ev.target instanceof Element && ev.target.closest('input,textarea,select,[contenteditable]'); }
  window.addEventListener('keydown', function(ev){
    if (!st.on) return;
    if (ev.key === 'Escape' && !ev.isComposing) { stop(ev); say({ kind: 'leave' }); return; }
    if (ev.key === ' ' && !typing(ev)) { stop(ev); if (!held) { held = true; hover = null; stage.style.opacity = '.25'; bridge(); draw(); } }
  }, true);
  function letGo(){ if (!held) return; held = false; stage.style.opacity = ''; bridge(); draw(); }
  window.addEventListener('keyup', function(ev){ if (ev.key === ' ' && held) { stop(ev); letGo(); } }, true);
  window.addEventListener('blur', letGo);
  window.addEventListener('message', function(ev){
    var d = ev.data;
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch (_) { return; } }
    if (!d) return;
    if (d.type === T && d.kind === 'probe') {
      say(typeof d.generation === 'number' ? { kind: 'ready', generation: d.generation } : { kind: 'ready' });
      return;
    }
    if (d.type === T && d.state) {
      st = d.state;
      if (!st.on) { hover = null; drag = null; letGo(); }
      if (!st.picking) picks = {};
      bridge();
      runLocate();
      return;
    }
    if (picture) return;
    if (d.type === 'od:comment-hover') { hover = d.target; if (!st.picking && !st.editing) draw(); return; }
    if (d.type === 'od:comment-target' && active()) {
      hover = null;
      var a = d.target;
      pick({ kind: 'element', selector: a.selector, elementId: a.elementId, label: a.label, name: a.name, text: a.text, state: a.state }, a.position);
      return;
    }
    if (d.type === 'od:comment-located' && d.requestId === T) {
      waiting = false;
      pageState = d.pageState || [];
      placed = {};
      (d.results || []).forEach(function(r){
        if (picks[r.id] && r.position) picks[r.id].rect = r.position;
        else placed[r.id] = r.position;
      });
      settle();
      if (again) { again = false; runLocate(); }
      return;
    }
    if (d.type === 'od:preview-scroll') locate();
  });
  window.addEventListener('resize', locate);
  window.addEventListener('popstate', locate);
  window.addEventListener('hashchange', locate);
  if (window.visualViewport) { window.visualViewport.addEventListener('resize', locate); window.visualViewport.addEventListener('scroll', locate); }
  say({ kind: 'ready' });
})();`;
