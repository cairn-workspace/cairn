import {
  designSrcdoc,
  PREVIEW_OPEN_LINK_TYPE,
  safePreviewOpenLinkUrl,
  withPreviewCsp,
} from "../../../../packages/shared/src/srcdoc-html";

export function outputPreviewDocument(html: string): string {
  return designSrcdoc(withPreviewCsp(html));
}

export const LIVE_PAGE_HEIGHT = { initial: 320, min: 80, max: 560 };

export function livePageHeight(content: number): number {
  return Math.min(LIVE_PAGE_HEIGHT.max, Math.max(LIVE_PAGE_HEIGHT.min, content));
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

export const OUTPUT_PREVIEW_BRIDGE = `(function(){
  var OPEN = ${JSON.stringify(PREVIEW_OPEN_LINK_TYPE)};
  function send(url){
    try { window.nsh.postMessage(JSON.stringify({ type: OPEN, url: String(url) })); } catch (_) {}
  }
  window.addEventListener('message', function(e){
    var d = e.data;
    if (d && d.type === OPEN && typeof d.url === 'string') send(d.url);
  });
  window.open = function(u){
    try { send(new URL(String(u), location.href).href); } catch (_) {}
    return null;
  };
})();`;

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
