// SPDX-License-Identifier: Apache-2.0. Modified by Cairn from nexu-io/open-design@07258801 apps/web/src/runtime/comment-bridge.ts
export const COMMENT_BRIDGE_MESSAGES = {
  mode: 'od:comment-mode',
  target: 'od:comment-target',
  hover: 'od:comment-hover',
  locate: 'od:comment-locate',
  located: 'od:comment-located',
  scroll: 'od:preview-scroll',
  ready: 'od:comment-ready',
} as const;

export interface BridgeRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BridgeTarget {
  elementId: string;
  selector: string;
  label: string;
  name: string;
  text: string;
  state: string[];
  position: BridgeRect;
  viewport: { width: number; height: number };
}

export interface BridgeLocated {
  id: string;
  state: 'anchored' | 'moved' | 'lost';
  position: BridgeRect | null;
}

export function buildCommentBridgeScript(): string {
  return `<style data-od-comment-bridge>html[data-od-comment-mode],html[data-od-comment-mode] *{cursor:crosshair!important}</style><script data-od-comment-bridge>(function(){
  var commentEnabled = false;
  var ANNOTATED = '[data-od-id], [data-screen-label], [data-cairn-id]';
  var CONTROL = 'button, a[href], [role="button"], [role="tab"], [role="switch"], input, select, textarea, label';
  var MEDIA = 'img, svg, h1, h2, h3, h4, h5, h6';
  var STATE = '[aria-pressed="true"], [aria-selected="true"], [aria-current]:not([aria-current="false"]), [aria-checked="true"]';
  function visible(el){ try { var r=el.getBoundingClientRect(); return r.width >= 1 && r.height >= 1; } catch (_) { return false; } }
  function esc(value){ return String(value).replace(/"/g, String.fromCharCode(92) + '"'); }
  function clean(value, max){ return String(value || '').replace(/\\s+/g, ' ').trim().slice(0, max); }
  function annotatedElementIdFor(el){
    return el.getAttribute('data-od-id') || el.getAttribute('data-cairn-id') || el.getAttribute('data-screen-label') || null;
  }
  function annotatedSelectorFor(el){
    var odId = el.getAttribute('data-od-id');
    if (odId) return '[data-od-id="' + esc(odId) + '"]';
    var cairnId = el.getAttribute('data-cairn-id');
    if (cairnId) return '[data-cairn-id="' + esc(cairnId) + '"]';
    var label = el.getAttribute('data-screen-label');
    if (label) return '[data-screen-label="' + esc(label) + '"]';
    return null;
  }
  function structuralSelectorFor(el){
    var parts = [];
    var node = el;
    while (node && node.nodeType === 1 && node !== document.documentElement) {
      if (node.id) { parts.unshift('#' + CSS.escape(node.id)); break; }
      var tag = node.tagName.toLowerCase();
      var parent = node.parentElement;
      if (!parent) { parts.unshift(tag); break; }
      var same = Array.prototype.filter.call(parent.children, function(c){ return c.tagName === node.tagName; });
      parts.unshift(same.length > 1 ? tag + ':nth-of-type(' + (same.indexOf(node) + 1) + ')' : tag);
      node = parent;
    }
    return parts.join(' > ');
  }
  function nameOf(el){
    return clean(el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt') || el.getAttribute('placeholder') || '', 80);
  }
  function groupOf(el){
    var node = el.parentElement;
    while (node && node !== document.body) {
      var role = node.getAttribute('role');
      if ((role === 'group' || role === 'radiogroup' || role === 'tablist' || role === 'toolbar') && node.getAttribute('aria-label')) return clean(node.getAttribute('aria-label'), 40);
      node = node.parentElement;
    }
    return '';
  }
  function pageState(){
    var out = [];
    var on = document.querySelectorAll(STATE);
    for (var i = 0; i < on.length && out.length < 4; i++) {
      var group = groupOf(on[i]);
      if (!group || !visible(on[i])) continue;
      var line = group + '：' + clean(nameOf(on[i]) || on[i].textContent, 40);
      if (out.indexOf(line) < 0) out.push(line);
    }
    return out;
  }
  function pickable(clicked){
    if (!clicked || clicked.nodeType !== 1) return null;
    var annotated = clicked.closest && clicked.closest(ANNOTATED);
    if (annotated) return annotated;
    var named = clicked.closest && (clicked.closest(CONTROL) || clicked.closest(MEDIA));
    if (named) return named;
    if (clicked === document.body || clicked === document.documentElement) return null;
    return clicked;
  }
  function targetFrom(el){
    if (!el || !visible(el)) return null;
    var id = annotatedElementIdFor(el) || '';
    var selector = annotatedSelectorFor(el) || structuralSelectorFor(el);
    if (!selector) return null;
    var rect = el.getBoundingClientRect();
    return {
      elementId: id.slice(0, 200),
      selector: selector.slice(0, 1000),
      label: (el.tagName || 'element').toLowerCase(),
      name: nameOf(el),
      text: clean(el.textContent, 160),
      state: pageState(),
      position: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      viewport: { width: window.innerWidth, height: window.innerHeight }
    };
  }
  function find(data){
    var el = null;
    try { el = data.selector ? document.querySelector(String(data.selector)) : null; } catch (_) { console.debug('cairn: recoverable operation failed', _); }
    if (!el && data.elementId) {
      var id = esc(data.elementId);
      el = document.querySelector('[data-od-id="' + id + '"], [data-cairn-id="' + id + '"], [data-screen-label="' + id + '"]');
    }
    if (!el && data.text) {
      var all = document.querySelectorAll(data.label || '*');
      for (var i = 0; i < all.length && !el; i++) {
        if (clean(all[i].textContent, 160) === data.text) el = all[i];
      }
    }
    return el;
  }
  var scrollPending = false;
  function postScroll(){
    var frame = document.scrollingElement || document.documentElement;
    window.parent.postMessage({ type: 'od:preview-scroll', left: Math.round(frame.scrollLeft || 0), top: Math.round(frame.scrollTop || 0) }, '*');
  }
  function schedulePostScroll(){
    if (scrollPending) return;
    scrollPending = true;
    var raf = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame
      : (typeof window.requestAnimationFrame === 'function' ? window.requestAnimationFrame.bind(window) : function(cb){ return setTimeout(cb, 16); });
    raf(function(){
      scrollPending = false;
      postScroll();
    });
  }
  window.addEventListener('message', function(ev){
    var data = ev && ev.data;
    if (!data || !data.type) return;
    if (data.type === 'od:comment-mode') {
      commentEnabled = !!data.enabled;
      document.documentElement.toggleAttribute('data-od-comment-mode', commentEnabled);
      return;
    }
    if (data.type === 'od:comment-locate') {
      var results = [];
      var items = Array.isArray(data.items) ? data.items : [];
      for (var i = 0; i < items.length; i++) {
        var el = find(items[i]);
        var target = targetFrom(el);
        var how = !target ? 'lost' : (items[i].elementId && target.elementId === items[i].elementId) || target.selector === items[i].selector ? 'anchored' : 'moved';
        results.push({ id: items[i].id, state: how, position: target ? target.position : null });
      }
      window.parent.postMessage({ type: 'od:comment-located', requestId: data.requestId, results: results, pageState: pageState() }, '*');
    }
  });
  document.addEventListener('mousemove', function(ev){
    if (!commentEnabled) return;
    window.parent.postMessage({ type: 'od:comment-hover', target: targetFrom(pickable(ev.target)) }, '*');
  }, true);
  document.addEventListener('mouseleave', function(){
    if (commentEnabled) window.parent.postMessage({ type: 'od:comment-hover', target: null }, '*');
  });
  function swallow(ev){
    if (!commentEnabled) return;
    ev.preventDefault();
    ev.stopPropagation();
  }
  document.addEventListener('pointerdown', swallow, true);
  document.addEventListener('mousedown', swallow, true);
  document.addEventListener('click', function(ev){
    if (!commentEnabled) return;
    swallow(ev);
    var target = targetFrom(pickable(ev.target));
    if (target) window.parent.postMessage({ type: 'od:comment-target', target: target }, '*');
  }, true);
  document.addEventListener('keydown', function(ev){
    if (commentEnabled && ev.key === 'Escape' && !ev.isComposing) window.parent.postMessage({ type: 'od:preview-keydown', key: 'Escape' }, '*');
  });
  document.addEventListener('scroll', schedulePostScroll, true);
  document.addEventListener('click', function(){ if (!commentEnabled) setTimeout(schedulePostScroll, 350); }, true);
  window.addEventListener('resize', schedulePostScroll);
  window.parent.postMessage({ type: 'od:comment-ready' }, '*');
})();</script>`;
}
