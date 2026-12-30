import {
  designSrcdoc,
  PREVIEW_OPEN_LINK_TYPE,
  safePreviewOpenLinkUrl,
  withPreviewCsp,
} from "../../../../packages/shared/src/ui-tokens/srcdoc-html";

export function outputPreviewDocument(html: string): string {
  return designSrcdoc(withPreviewCsp(html));
}

const PAGE_HEIGHT_TYPE = "cairn:page-height";

export const PAGE_HEIGHT_BRIDGE = `(function(){
  var last = 0;
  function measure(){
    var body = document.body;
    if (!body) return;
    var height = Math.ceil(Math.max(body.getBoundingClientRect().bottom + window.scrollY + parseFloat(getComputedStyle(body).marginBottom || '0'), body.scrollHeight));
    if (height === last) return;
    last = height;
    try { window.nsh.postMessage(JSON.stringify({ type: ${JSON.stringify(PAGE_HEIGHT_TYPE)}, height: height })); } catch (_) {}
  }
  measure();
  new ResizeObserver(measure).observe(document.body);
})();`;

export function measuredPageHeight(data: string): number | null {
  try {
    const message: unknown = JSON.parse(data);
    if (typeof message !== "object" || message === null) return null;
    const { type, height } = message as Record<string, unknown>;
    return type === PAGE_HEIGHT_TYPE && typeof height === "number" && Number.isFinite(height) && height > 0 ? height : null;
  } catch {
    return null;
  }
}

export const PAGE_THUMBNAIL_WIDTH = 1000;

export function pageThumbnailDocument(html: string, width: number): string {
  return `${outputPreviewDocument(html)}<style>html{zoom:${(width / PAGE_THUMBNAIL_WIDTH).toFixed(4)};overflow:hidden!important}</style>`;
}

export const STAGE_SCROLL_TYPE = "cairn:stage-scroll";
export const STAGE_POINTER_TYPE = "cairn:stage-pointer";

export interface StageScrollSignal {
  deltaY: number;
  scrollY: number;
  atBottom: boolean;
}

export const OUTPUT_PREVIEW_BRIDGE = `(function(){
  var OPEN = ${JSON.stringify(PREVIEW_OPEN_LINK_TYPE)};
  var SCROLL = ${JSON.stringify(STAGE_SCROLL_TYPE)};
  var POINTER = ${JSON.stringify(STAGE_POINTER_TYPE)};
  var lastWinY = window.scrollY || 0;
  var lastElY = typeof WeakMap === 'function' ? new WeakMap() : null;
  var queued = null;
  function post(payload){
    try { window.nsh.postMessage(JSON.stringify(payload)); } catch (_) {}
  }
  function send(url){
    post({ type: OPEN, url: String(url) });
  }
  function flushScroll(){
    var next = queued;
    queued = null;
    if (!next) return;
    post({ type: SCROLL, deltaY: next.deltaY, scrollY: next.scrollY, atBottom: next.atBottom });
  }
  function scheduleScroll(deltaY, scrollY, atBottom){
    if (Math.abs(deltaY) < 1) return;
    if (queued) {
      queued.deltaY += deltaY;
      queued.scrollY = scrollY;
      queued.atBottom = atBottom;
      return;
    }
    queued = { deltaY: deltaY, scrollY: scrollY, atBottom: atBottom };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(flushScroll);
    else flushScroll();
  }
  window.addEventListener('message', function(e){
    var d = e.data;
    if (d && d.type === OPEN && typeof d.url === 'string') send(d.url);
  });
  window.addEventListener('scroll', function(e){
    var t = e.target;
    if (!t || t === document || t === window || t === document.documentElement || t === document.body) {
      var y = Math.max(0, window.scrollY || document.documentElement.scrollTop || 0);
      var h = document.documentElement.scrollHeight || (document.body ? document.body.scrollHeight : 0);
      var vh = window.innerHeight || 0;
      var dy = y - lastWinY;
      lastWinY = y;
      scheduleScroll(dy, y, h > 0 && y + vh >= h - 24);
      return;
    }
    if (!lastElY || typeof t.scrollTop !== 'number') return;
    var elY = Math.max(0, t.scrollTop);
    var prev = lastElY.has(t) ? lastElY.get(t) : elY;
    lastElY.set(t, elY);
    var eh = t.scrollHeight || 0;
    var evh = t.clientHeight || 0;
    scheduleScroll(elY - prev, elY, eh > 0 && elY + evh >= eh - 24);
  }, true);
  window.addEventListener('pointerdown', function(){
    post({ type: POINTER });
  }, true);
  window.open = function(u){
    try { send(new URL(String(u), location.href).href); } catch (_) {}
    return null;
  };
})();`;

export function stageScrollFromMessage(data: string): StageScrollSignal | null {
  let msg: unknown;
  try {
    msg = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof msg !== "object" || msg === null) return null;
  const record = msg as Record<string, unknown>;
  if (record.type !== STAGE_SCROLL_TYPE) return null;
  if (typeof record.deltaY !== "number" || !Number.isFinite(record.deltaY)) return null;
  if (typeof record.scrollY !== "number" || !Number.isFinite(record.scrollY) || record.scrollY < 0) return null;
  if (typeof record.atBottom !== "boolean") return null;
  return { deltaY: record.deltaY, scrollY: record.scrollY, atBottom: record.atBottom };
}

export function stagePointerDownFromMessage(data: string): boolean {
  let msg: unknown;
  try {
    msg = JSON.parse(data);
  } catch {
    return false;
  }
  if (typeof msg !== "object" || msg === null) return false;
  return (msg as Record<string, unknown>).type === STAGE_POINTER_TYPE;
}

export function outputPreviewLinkFromMessage(data: string): string | null {
  let msg: unknown;
  try {
    msg = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof msg !== "object" || msg === null) return null;
  const record = msg as Record<string, unknown>;
  if (record.type !== PREVIEW_OPEN_LINK_TYPE) return null;
  return safePreviewOpenLinkUrl(record.url);
}
