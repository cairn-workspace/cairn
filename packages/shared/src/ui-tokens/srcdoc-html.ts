import { PAGE_PREVIEW_CSP } from './brand.js';
import { buildCommentBridgeScript } from './vendor-open-design/comment-bridge.js';
import { buildSnapshotBridgeScript } from './vendor-open-design/snapshot-bridge.js';

const BODY_CLOSE = /<\/body\s*>/gi;

const UNVERSIONED_HTML_CSP = `${PAGE_PREVIEW_CSP}; script-src 'unsafe-inline'`;
const PREVIEW_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${UNVERSIONED_HTML_CSP}">`;
const LEADING_DOCTYPE = /^\s*<!doctype[^>]*>/i;

export function withPreviewCsp(html: string): string {
  const bom = html.startsWith('\uFEFF') ? '\uFEFF' : '';
  const rest = bom === '' ? html : html.slice(1);
  const doctype = LEADING_DOCTYPE.exec(rest)?.[0] ?? '';
  return `${bom}${doctype}${PREVIEW_CSP_META}${rest.slice(doctype.length)}`;
}

export function injectBeforeBodyEnd(html: string, payload: string): string {
  let at = -1;
  for (const match of html.matchAll(BODY_CLOSE)) at = match.index;
  return at < 0 ? html + payload : html.slice(0, at) + payload + html.slice(at);
}

export const PREVIEW_OPEN_LINK_TYPE = 'od:preview-open-link';

export function safePreviewOpenLinkUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol === 'http:' ||
      parsed.protocol === 'https:' ||
      parsed.protocol === 'mailto:'
    ) {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

export const FRAME_SANDBOX = 'allow-scripts allow-forms allow-downloads';

export const PREVIEW_THEME_SYNC_TYPE = 'cairn:theme-sync';

export type PreviewThemeMode = 'dark' | 'light';

export interface PreviewThemeSync {
  readonly theme: PreviewThemeMode;
  readonly tokens: Readonly<Record<string, string>>;
}

const PREVIEW_TOKEN_MAP = [
  ['--canvas', '--cairn-canvas'],
  ['--background', '--cairn-bg'],
  ['--card', '--cairn-card'],
  ['--popover', '--cairn-popover'],
  ['--foreground', '--cairn-fg'],
  ['--muted-foreground', '--cairn-muted'],
  ['--primary', '--cairn-primary'],
  ['--primary-foreground', '--cairn-primary-fg'],
  ['--border', '--cairn-border'],
  ['--destructive', '--cairn-danger'],
  ['--running', '--cairn-success'],
  ['--radius-card', '--cairn-radius-card'],
  ['--radius-control', '--cairn-radius-control'],
] as const;

const DEFAULT_DARK_TOKENS: Record<string, string> = {
  '--cairn-canvas': '#121212',
  '--cairn-bg': '#191919',
  '--cairn-card': '#242424',
  '--cairn-popover': '#2e2e2e',
  '--cairn-fg': '#ededec',
  '--cairn-muted': '#b4b4b2',
  '--cairn-primary': '#1c63c7',
  '--cairn-primary-fg': '#ffffff',
  '--cairn-border': 'rgb(255 255 255 / 0.1)',
  '--cairn-danger': '#ffa39c',
  '--cairn-success': '#3fb950',
  '--cairn-radius-card': '12px',
  '--cairn-radius-control': '8px',
};

const DEFAULT_LIGHT_TOKENS: Record<string, string> = {
  '--cairn-canvas': '#f4f4f1',
  '--cairn-bg': '#ffffff',
  '--cairn-card': '#ffffff',
  '--cairn-popover': '#ffffff',
  '--cairn-fg': '#1a1a18',
  '--cairn-muted': '#5c5c58',
  '--cairn-primary': '#1c63c7',
  '--cairn-primary-fg': '#ffffff',
  '--cairn-border': 'rgb(0 0 0 / 0.1)',
  '--cairn-danger': '#c93640',
  '--cairn-success': '#22863a',
  '--cairn-radius-card': '12px',
  '--cairn-radius-control': '8px',
};

export const DEFAULT_DARK_PREVIEW_TOKENS: Readonly<Record<string, string>> = DEFAULT_DARK_TOKENS;
export const DEFAULT_LIGHT_PREVIEW_TOKENS: Readonly<Record<string, string>> = DEFAULT_LIGHT_TOKENS;
export const PREVIEW_HOST_TOKEN_MAP = PREVIEW_TOKEN_MAP;

export function buildPreviewThemeSyncPayload(themeSync: PreviewThemeSync): string {
  const cssVars = Object.entries(themeSync.tokens)
    .map(([key, value]) => `${key}:${value}`)
    .join(';');
  const css = [
    `:root{${cssVars};--cairn-theme:${themeSync.theme}}`,
    `:where(html){color-scheme:${themeSync.theme}}`,
    ':where(body){background-color:var(--cairn-canvas);color:var(--cairn-fg);font-family:system-ui,-apple-system,"PingFang SC","Segoe UI",sans-serif}',
  ].join('');
  const safeTheme = themeSync.theme === 'light' ? 'light' : 'dark';
  const safeSyncType = JSON.stringify(PREVIEW_THEME_SYNC_TYPE);
  const script = `<script data-cairn-theme-sync>(function(){
  var root = document.documentElement;
  if (!root) return;
  root.setAttribute('data-cairn-theme', ${JSON.stringify(safeTheme)});
  window.addEventListener('message', function(e){
    var msg = e && e.data;
    if (!msg || typeof msg !== 'object' || msg.type !== ${safeSyncType}) return;
    var nextTheme = msg.theme === 'light' ? 'light' : 'dark';
    root.setAttribute('data-cairn-theme', nextTheme);
    root.style.colorScheme = nextTheme;
    root.style.setProperty('--cairn-theme', nextTheme);
    var tokens = msg.tokens;
    if (tokens && typeof tokens === 'object') {
      for (var k in tokens) {
        if (Object.prototype.hasOwnProperty.call(tokens, k) && k.indexOf('--cairn-') === 0) {
          root.style.setProperty(k, String(tokens[k]));
        }
      }
    }
  });
})();</script>`;
  return `<style data-cairn-theme-tokens>${css}</style>${script}`;
}

export function buildPreviewSandboxShim(): string {
  return `<script data-od-sandbox-shim>(function(){
  function makeStore(){
    var data = {};
    var api = {
      getItem: function(k){ return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null; },
      setItem: function(k, v){ data[k] = String(v); },
      removeItem: function(k){ delete data[k]; },
      clear: function(){ data = {}; },
      key: function(i){ return Object.keys(data)[i] || null; }
    };
    Object.defineProperty(api, 'length', { get: function(){ return Object.keys(data).length; } });
    return api;
  }
  function tryShim(name){
    var works = false;
    try { works = !!window[name] && typeof window[name].getItem === 'function'; void window[name].length; }
    catch (_) { works = false; }
    if (works) return;
    try { Object.defineProperty(window, name, { configurable: true, value: makeStore() }); }
    catch (_) { try { window[name] = makeStore(); } catch (__) { console.debug('cairn: recoverable operation failed', __); } }
  }
  tryShim('localStorage');
  tryShim('sessionStorage');
  function shimHistoryMethod(name){
    try {
      var h = window.history;
      var original = h && h[name];
      if (typeof original !== 'function') return;
      h[name] = function(state, title, url){
        try { return original.call(h, state, title, url); }
        catch (_) { return undefined; }
      };
    } catch (_) { console.debug('cairn: recoverable operation failed', _); }
  }
  shimHistoryMethod('pushState');
  shimHistoryMethod('replaceState');
  var localSubmitActivations = new WeakMap();
  var localSubmitCounts = new WeakMap();
  document.addEventListener('submit', function(e){
    if (e.target instanceof HTMLFormElement) {
      localSubmitCounts.set(e.target, (localSubmitCounts.get(e.target) || 0) + 1);
    }
  }, true);
  function rememberLocalSubmit(e){
    if (!(e.target instanceof Element)) return;
    var control;
    if (e.type === 'click') {
      control = e.target.closest('button, input');
      if (!control || control.type !== 'submit') return;
    } else {
      if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      var input = e.target;
      if (!(input instanceof HTMLInputElement) || !/^(text|email|tel|url|search|password|number)$/.test(input.type)) return;
      var inputForm = input.form;
      if (!inputForm) return;
      control = Array.from(inputForm.elements).find(function(el){
        return (el instanceof HTMLButtonElement || el instanceof HTMLInputElement) && el.type === 'submit' && !el.matches(':disabled');
      });
    }
    if (!control || control.matches(':disabled') || !control.form) return;
    localSubmitActivations.set(e, { form: control.form, submitter: control, count: localSubmitCounts.get(control.form) || 0 });
  }
  function finishLocalSubmit(e){
    var activation = localSubmitActivations.get(e);
    if (!activation) return;
    setTimeout(function(){
      var form = activation.form;
      var submitter = activation.submitter;
      if (e.defaultPrevented || !form.isConnected || submitter.matches(':disabled')) return;
      if ((localSubmitCounts.get(form) || 0) !== activation.count) return;
      if (!form.noValidate && !submitter.formNoValidate && !form.reportValidity()) return;
      form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true, submitter: submitter }));
    }, 0);
  }
  ['click', 'keydown'].forEach(function(type){
    document.addEventListener(type, rememberLocalSubmit, true);
    document.addEventListener(type, finishLocalSubmit);
  });
  function setLocalHash(hash){
    if (location.hash === hash) return;
    if (location.protocol === 'blob:') {
      var oldUrl = location.href;
      try {
        history.pushState(null, '', oldUrl.split('#')[0] + hash);
        if (location.hash === hash) {
          window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL: oldUrl, newURL: location.href }));
        }
      } catch (_) { console.debug('cairn: recoverable operation failed', _); }
      return;
    }
    location.hash = hash;
  }
  document.addEventListener('click', function(e){
    if (e.defaultPrevented) return;
    if (!e.target || !(e.target instanceof Element)) return;
    var link = e.target.closest('a[href]');
    if (!link) return;
    var href = link.getAttribute('href');
    if (href === null) return;
    var isAnchor = href.indexOf('#') === 0 || href === '';
    if (isAnchor) {
      e.preventDefault();
      if (href === '' || href === '#') {
        window.scrollTo({ top: 0 });
        history.replaceState(null, '', ' ');
      } else {
        var targetId = href.slice(1);
        var target = targetId ? document.getElementById(targetId) : null;
        if (target) {
          target.scrollIntoView();
          if (location.hash === href) history.replaceState(null, '', ' ');
          setLocalHash(href);
        } else {
          setLocalHash(href);
        }
      }
    } else {
      e.preventDefault();
      try {
        var parsedUrl = new URL(href, location.href);
        var safe = parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:' || parsedUrl.protocol === 'mailto:';
        if (safe) window.parent.postMessage({ type: 'od:preview-open-link', url: parsedUrl.href }, '*');
      } catch (_) { console.debug('cairn: recoverable operation failed', _); }
    }
  });
})();</script>`;
}

function buildPreviewContainmentPayload(): string {
  const css = [
    '[data-cairn-table-scroll]{position:relative;display:block;width:100%;max-width:100%;min-width:0;box-sizing:border-box}',
    ':where([data-cairn-table-scroller]){display:block;width:100%;max-width:100%;min-width:0;overflow-x:auto;-webkit-overflow-scrolling:touch;overscroll-behavior-x:contain;scrollbar-width:thin}',
    "[data-cairn-table-scroll]::before,[data-cairn-table-scroll]::after{content:'';position:absolute;top:0;bottom:0;width:24px;pointer-events:none;opacity:0;transition:opacity 160ms ease;z-index:2}",
    '[data-cairn-table-scroll]::before{left:0;background:linear-gradient(to right,var(--cairn-scroll-edge,rgba(0,0,0,0.22)),transparent)}',
    '[data-cairn-table-scroll]::after{right:0;background:linear-gradient(to left,var(--cairn-scroll-edge,rgba(0,0,0,0.22)),transparent)}',
    '[data-cairn-table-scroll][data-overflow-left="true"]::before{opacity:1}',
    '[data-cairn-table-scroll][data-overflow-right="true"]::after{opacity:1}',
    '[data-cairn-table-hint]{position:relative;z-index:3;display:none;align-items:center;justify-content:flex-end;gap:4px;padding:4px 2px 0;font:500 11px/1.2 system-ui,-apple-system,sans-serif;opacity:0.68;pointer-events:none;user-select:none}',
    '[data-cairn-table-scroll][data-overflow-right="true"][data-scrolled="false"]>[data-cairn-table-hint]{display:flex}',
    '@media (max-width:720px){',
    ':where([data-cairn-table-scroller]>table){min-width:100%}',
    ':where([data-cairn-table-scroller]>table[data-cairn-wide-table="true"]){min-width:max(100%,520px)}',
    'pre:not([data-cairn-scroll-ready]){max-width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch;overscroll-behavior-x:contain}',
    '}',
  ].join('');
  return `<style data-cairn-preview-containment>${css}</style><script data-cairn-preview-containment>(function(){
  var root = document.documentElement;
  if (!root || root.hasAttribute('data-cairn-deck') || root.hasAttribute('data-slides')) return;
  var wrappers = [];
  function isScrollableX(el){
    if (!el || el === document.body || el === root) return false;
    var cs = getComputedStyle(el);
    var ov = cs.overflowX;
    if (ov !== 'auto' && ov !== 'scroll' && ov !== 'overlay') return false;
    var disp = cs.display;
    return disp !== 'inline' && disp !== 'contents' && disp !== 'table' && disp !== 'table-row' && disp !== 'table-row-group' && disp !== 'table-header-group' && disp !== 'table-footer-group';
  }
  function hasOnlyTableBranch(el, branch){
    var nodes = el.childNodes;
    for (var i = 0; i < nodes.length; i += 1) {
      var node = nodes[i];
      if (node.nodeType === 3) {
        if (node.textContent && node.textContent.trim() !== '') return false;
      } else if (node.nodeType === 1) {
        if (node !== branch && node.tagName !== 'TABLE') return false;
      }
    }
    return true;
  }
  function findTableScroller(table){
    var branch = table;
    var cur = table.parentElement;
    while (cur && cur !== document.body && cur !== root) {
      if (cur.hasAttribute('data-cairn-table-scroll') || cur.hasAttribute('data-cairn-deck') || cur.hasAttribute('data-slides')) {
        return null;
      }
      if (!hasOnlyTableBranch(cur, branch)) return null;
      if (isScrollableX(cur)) return cur;
      branch = cur;
      cur = cur.parentElement;
    }
    return null;
  }
  function resolveBg(el){
    var cur = el;
    while (cur && cur.nodeType === 1) {
      var bg = getComputedStyle(cur).backgroundColor;
      if (bg && bg !== 'transparent' && !/^rgba\\([^)]*,\\s*0(?:\\.0+)?\\s*\\)$/.test(bg)) return bg;
      cur = cur.parentElement;
    }
    return '';
  }
  function colCount(table){
    var max = 0;
    var rows = table.rows || [];
    for (var i = 0; i < Math.min(rows.length, 4); i += 1) {
      var cells = rows[i].cells ? rows[i].cells.length : 0;
      if (cells > max) max = cells;
    }
    return max;
  }
  function syncBg(entry){
    if (!entry.wrap.isConnected) return;
    var bg = resolveBg(entry.scroller);
    if (bg && bg !== entry.bg) {
      entry.bg = bg;
      entry.wrap.style.setProperty('--cairn-scroll-edge', bg);
    }
  }
  function sync(entry){
    var scroller = entry.scroller;
    var wrap = entry.wrap;
    if (!wrap.isConnected) return;
    var maxScroll = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
    var overflowRight = maxScroll > 2 && scroller.scrollLeft < maxScroll - 2;
    var overflowLeft = maxScroll > 2 && scroller.scrollLeft > 2;
    wrap.setAttribute('data-overflow-right', overflowRight ? 'true' : 'false');
    wrap.setAttribute('data-overflow-left', overflowLeft ? 'true' : 'false');
    wrap.setAttribute('data-scrolled', scroller.scrollLeft > 4 ? 'true' : 'false');
  }
  function wrapTable(table){
    if (!table || table.closest('[data-cairn-table-scroll],[data-cairn-deck],[data-slides]')) return;
    var parent = table.parentElement;
    if (!parent) return;
    if (colCount(table) >= 3) table.setAttribute('data-cairn-wide-table', 'true');
    var existingScroller = findTableScroller(table);
    var host = existingScroller ? existingScroller.parentElement : parent;
    if (!host) return;
    var wrap = document.createElement('div');
    wrap.setAttribute('data-cairn-table-scroll', '');
    wrap.setAttribute('data-overflow-left', 'false');
    wrap.setAttribute('data-overflow-right', 'false');
    wrap.setAttribute('data-scrolled', 'false');
    var scroller = existingScroller || document.createElement('div');
    scroller.setAttribute('data-cairn-table-scroller', '');
    if (!scroller.hasAttribute('tabindex')) scroller.setAttribute('tabindex', '0');
    var hint = document.createElement('div');
    hint.setAttribute('data-cairn-table-hint', '');
    hint.setAttribute('aria-hidden', 'true');
    hint.textContent = '↔';
    if (existingScroller) {
      host.insertBefore(wrap, existingScroller);
      wrap.appendChild(existingScroller);
    } else {
      parent.insertBefore(wrap, table);
      scroller.appendChild(table);
      wrap.appendChild(scroller);
    }
    wrap.appendChild(hint);
    var entry = { wrap: wrap, scroller: scroller, bg: '' };
    wrappers.push(entry);
    syncBg(entry);
    scroller.addEventListener('scroll', function(){ sync(entry); }, { passive: true });
    if (typeof ResizeObserver === 'function') {
      var ro = new ResizeObserver(function(){ sync(entry); });
      ro.observe(wrap);
      ro.observe(scroller);
      ro.observe(table);
    }
    sync(entry);
  }
  var savedBodyOverflowX = null;
  var savedRootOverflowX = null;
  function syncRootOverflow(){
    if (!document.body) return;
    if (window.innerWidth <= 720 && root.scrollWidth > window.innerWidth + 2) {
      if (savedBodyOverflowX === null && getComputedStyle(document.body).overflowX === 'hidden') {
        savedBodyOverflowX = document.body.style.overflowX || '';
        document.body.style.overflowX = 'auto';
      }
      if (savedRootOverflowX === null && getComputedStyle(root).overflowX === 'hidden') {
        savedRootOverflowX = root.style.overflowX || '';
        root.style.overflowX = 'auto';
      }
    } else if (window.innerWidth > 720) {
      if (savedBodyOverflowX !== null) {
        document.body.style.overflowX = savedBodyOverflowX;
        savedBodyOverflowX = null;
      }
      if (savedRootOverflowX !== null) {
        root.style.overflowX = savedRootOverflowX;
        savedRootOverflowX = null;
      }
    }
  }
  function scan(){
    if (root.hasAttribute('data-cairn-deck') || root.hasAttribute('data-slides')) return;
    var tables = document.querySelectorAll('table');
    for (var i = 0; i < tables.length; i += 1) wrapTable(tables[i]);
    for (var j = 0; j < wrappers.length; j += 1) {
      syncBg(wrappers[j]);
      sync(wrappers[j]);
    }
    syncRootOverflow();
  }
  var scanPending = false;
  function scheduleScan(){
    if (scanPending) return;
    scanPending = true;
    var raf = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame
      : (typeof window.requestAnimationFrame === 'function' ? window.requestAnimationFrame.bind(window) : function(cb){ return setTimeout(cb, 16); });
    raf(function(){
      scanPending = false;
      scan();
    });
  }
  scan();
  window.addEventListener('resize', scheduleScan, { passive: true });
  window.addEventListener('load', scheduleScan);
  if (typeof MutationObserver === 'function') {
    if (document.body) {
      new MutationObserver(scheduleScan).observe(document.body, { childList: true, subtree: true });
    }
    new MutationObserver(scheduleScan).observe(root, { attributes: true, attributeFilter: ['class', 'data-theme'] });
  }
})();</script>`;
}

export function designSrcdoc(html: string, themeSync?: PreviewThemeSync | null): string {
  const themePayload = themeSync != null ? buildPreviewThemeSyncPayload(themeSync) : '';
  return injectBeforeBodyEnd(
    html,
    themePayload +
      buildPreviewSandboxShim() +
      buildPreviewContainmentPayload() +
      buildCommentBridgeScript() +
      buildSnapshotBridgeScript(),
  );
}
