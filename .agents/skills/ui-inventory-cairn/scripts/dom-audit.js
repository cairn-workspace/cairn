// Runs in the page: audit(rootSelector) -> list of concrete defects inside the surface root.
window.__cairnAudit = function audit(rootSel) {
  const roots = rootSel ? [...document.querySelectorAll(rootSel)] : [document.body];
  const SCALE = [0, 2, 3, 3.5, 4, 6, 8, 10, 12, 14, 18];
  const out = [];
  const seen = new Set();
  const visible = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 2 && r.height > 2 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05; };
  // A shadow paints only when one of its layers has a colour that is not fully transparent (Tailwind leaves `rgba(0, 0, 0, 0) 0px 0px 0px 0px` layers on unshadowed boxes).
  const shadowPaints = (sh) => !!sh && sh !== 'none' && sh.split(/,(?![^(]*\))/).some((l) => !/rgba\([^)]*,\s*0\)|\/\s*0\)|transparent/.test(l));
  const painted = (cs) => (cs.backgroundColor && !/rgba\(0, 0, 0, 0\)|transparent/.test(cs.backgroundColor)) || shadowPaints(cs.boxShadow) || (parseFloat(cs.borderTopWidth) > 0 && !/rgba\(0, 0, 0, 0\)/.test(cs.borderTopColor));
  const name = (el) => { const t = el.getAttribute('data-testid') || el.getAttribute('data-slot') || el.getAttribute('role') || el.tagName.toLowerCase(); const txt = (el.innerText || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 24); return `${t}${txt ? ` "${txt}"` : ''}`; };
  const push = (kind, el, detail) => { const k = kind + '|' + name(el) + '|' + detail; if (seen.has(k)) return; seen.add(k); out.push({ kind, el: name(el), detail }); };
  const blurs = (sh) => sh === 'none' ? [] : sh.split(/,(?![^(]*\))/).filter((l) => !/inset/.test(l)).map((l) => { const nums = l.replace(/rgba?\([^)]*\)|#[0-9a-f]+/gi, '').trim().split(/\s+/).map(parseFloat); return { y: nums[1] || 0, blur: nums[2] || 0, color: (l.match(/rgba?\([^)]*\)/) || [''])[0] }; }).filter((b) => !/, 0\)$/.test(b.color));
  for (const root of roots) {
    const els = [root, ...root.querySelectorAll('*')];
    for (const el of els) {
      if (!visible(el)) continue;
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const rad = parseFloat(cs.borderTopLeftRadius) || 0;
      const isPainted = painted(cs);
      // 1. capsule on a tall, non-square box
      if (isPainted && rad >= Math.min(r.width, r.height) / 2 - 1 && r.height > 44 && Math.abs(r.width - r.height) > 8) push('capsule-blob', el, `${Math.round(r.width)}×${Math.round(r.height)} r=${cs.borderTopLeftRadius}`);
      // 2. radius off the scale (ignore full/circles)
      if (isPainted && rad > 0 && rad < Math.min(r.width, r.height) / 2 - 1 && !SCALE.some((s) => Math.abs(s - rad) < 0.3)) push('radius-off-scale', el, `r=${cs.borderTopLeftRadius}`);
      // 3. concentric nesting: painted child near a painted rounded ancestor's corner
      if (isPainted && rad > 0) {
        let p = el.parentElement; let depth = 0;
        while (p && depth < 6) { const pcs = getComputedStyle(p); const prad = parseFloat(pcs.borderTopLeftRadius) || 0; if (painted(pcs) && prad > 0) { const pr = p.getBoundingClientRect(); const prE = Math.min(prad, pr.height / 2, pr.width / 2); const inE = Math.min(rad, r.height / 2, r.width / 2); const dx = r.left - pr.left, dy = r.top - pr.top; const d = Math.min(dx, dy); if (dx >= 0 && dy >= 0 && d < prE && Math.abs(dx - dy) < 3) { const want = prE - d; if (Math.abs(want - inE) > 2.5) push('not-concentric', el, `inner r=${Math.round(inE)} inset=${Math.round(d)} outer r=${Math.round(prE)} (want inner ${Math.max(0, Math.round(want))} or outer ${Math.round(inE + d)}) in ${name(p)}`); } break; } p = p.parentElement; depth++; }
      }
      // 4. floating shadow on an in-flow element
      const bl = blurs(cs.boxShadow);
      const floating = el.closest('[role=dialog],[role=alertdialog],[role=menu],[role=listbox],[data-slot=popover-content],[data-slot=dropdown-menu-content],[data-slot=select-content],[data-slot=tooltip-content],[data-sonner-toast],[data-slot=dialog-content]');
      if (bl.some((b) => b.blur >= 16) && !floating && cs.position !== 'fixed') push('floating-shadow-in-flow', el, cs.boxShadow.split(/,(?![^(]*\))/).map((l) => l.trim()).filter((l) => !/rgba\(0, 0, 0, 0\)/.test(l)).join(', ').slice(0, 120));
      // 5. raw native control
      if (el.matches('input[type=date],input[type=time],input[type=datetime-local],input[type=color],input[type=range],select:not([aria-hidden=true]):not([tabindex="-1"]),input[type=checkbox]:not([data-slot]):not([aria-hidden=true]),input[type=radio]:not([aria-hidden=true]),input[type=file]:not([hidden])')) push('native-control', el, `${el.tagName.toLowerCase()}${el.type ? '[type=' + el.type + ']' : ''}`);
    }
    // 6. segmented / radio group option count
    for (const g of root.querySelectorAll('[role=radiogroup],[role=tablist]')) {
      if (!visible(g)) continue;
      const n = g.querySelectorAll('[role=radio],[role=tab]').length;
      const gr = g.getBoundingClientRect();
      if (n > 5) push('too-many-segments', g, `${n} options${gr.height > 44 ? `, wraps to ${Math.round(gr.height)}px tall` : ''}`);
    }
  }
  return out;
};
