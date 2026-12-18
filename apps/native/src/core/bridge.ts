export interface BridgeRequest {
  id: number;
  cmd: string;
  args: Record<string, unknown>;
}

export type PageNotice =
  | { type: 'link'; href: string }
  | { type: 'ready' }
  | { type: 'page-error'; message: string }
  | { type: 'busy'; composerDirty: boolean; dialogOpen: boolean };

export type BridgeInbound =
  | { kind: 'request'; request: BridgeRequest }
  | { kind: 'notice'; notice: PageNotice };

export function parsePageMessage(data: string): BridgeInbound | null {
  if (data.length > 1_000_000) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const msg = raw as Record<string, unknown>;
  if (typeof msg.cmd === 'string' && typeof msg.id === 'number') {
    const args =
      typeof msg.args === 'object' && msg.args !== null
        ? (msg.args as Record<string, unknown>)
        : {};
    return { kind: 'request', request: { id: msg.id, cmd: msg.cmd, args } };
  }
  if (msg.type === 'link' && typeof msg.href === 'string')
    return { kind: 'notice', notice: { type: 'link', href: msg.href } };
  if (msg.type === 'page-error' && typeof msg.message === 'string')
    return { kind: 'notice', notice: { type: 'page-error', message: msg.message } };
  if (msg.type === 'ready') return { kind: 'notice', notice: { type: 'ready' } };
  return null;
}

export function replyScript(id: number, ok: boolean, payload: unknown): string {
  return `window.__cairnNativeReply&&window.__cairnNativeReply(${JSON.stringify({ id, ok, payload: payload ?? null })});`;
}

export function eventScript(name: string, payload: unknown): string {
  return `window.__cairnNativeEvent&&window.__cairnNativeEvent(${JSON.stringify(name)},${JSON.stringify(payload ?? null)});`;
}

export const TAURI_SHIM_SCRIPT = `(function(){
  if (window.__TAURI__) return;
  var post = function(o){ try { window.nsh.postMessage(JSON.stringify(o)); } catch (e) {} };
  var seq = 0, waiting = {}, listeners = {};
  window.__cairnNativeReply = function(r){ var w = waiting[r.id]; if (!w) return; delete waiting[r.id]; if (r.ok) w.resolve(r.payload); else w.reject(new Error(String(r.payload))); };
  window.__cairnNativeEvent = function(name, payload){ (listeners[name] || []).slice().forEach(function(f){ try { f({ payload: payload }); } catch (e) {} }); };
  window.__TAURI__ = {
    core: { invoke: function(cmd, args){ return new Promise(function(resolve, reject){ var id = ++seq; waiting[id] = { resolve: resolve, reject: reject }; post({ id: id, cmd: cmd, args: args || {} }); }); } },
    event: { listen: function(name, cb){ (listeners[name] = listeners[name] || []).push(cb); return Promise.resolve(function(){ listeners[name] = (listeners[name] || []).filter(function(f){ return f !== cb; }); }); } },
    window: { getCurrentWindow: function(){ return { isFullscreen: function(){ return Promise.resolve(false); } }; } }
  };
})();`;

export const LINK_POLICY_SCRIPT = `(function(){
  var post = function(o){ try { window.nsh.postMessage(JSON.stringify(o)); } catch (e) {} };
  document.addEventListener('click', function(e){
    var a = e.target && e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    var external = false;
    try { external = new URL(a.href, location.href).origin !== location.origin; } catch (err) { external = true; }
    if (a.target === '_blank' || external || /^cairn:/.test(a.getAttribute('href') || '')) { e.preventDefault(); e.stopPropagation(); post({ type: 'link', href: a.href }); }
  }, true);
  window.open = function(url){ if (url) { try { post({ type: 'link', href: String(new URL(String(url), location.href)) }); } catch (err) {} } return null; };
  window.addEventListener('error', function(e){ post({ type: 'page-error', message: String(e.message) + ' @' + String(e.filename) + ':' + String(e.lineno) }); });
  window.addEventListener('unhandledrejection', function(e){ post({ type: 'page-error', message: 'rejection: ' + String(e.reason && e.reason.stack || e.reason) }); });
  var ce = console.error; console.error = function(){ try { post({ type: 'page-error', message: 'console: ' + Array.prototype.map.call(arguments, function(a){ return String(a && a.message ? a.message + ' | ' + String(a.stack).slice(0, 200) : a); }).join(' ').slice(0, 600) }); } catch (x) {} return ce.apply(console, arguments); };
  post({ type: 'ready' });
})();`;
