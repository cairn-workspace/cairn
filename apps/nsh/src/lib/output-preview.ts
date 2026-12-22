import {
  designSrcdoc,
  PREVIEW_OPEN_LINK_TYPE,
  safePreviewOpenLinkUrl,
  withPreviewCsp,
} from "../../../web/src/board/artifact/srcdoc-html";

export function outputPreviewDocument(html: string): string {
  return designSrcdoc(withPreviewCsp(html));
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
