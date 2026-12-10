(() => {
  try {
    let theme = localStorage.getItem('cairn-theme');
    if (theme !== 'light' && theme !== 'dark') {
      theme = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    }
    if (theme === 'light') document.documentElement.classList.add('light');
    document.documentElement.dataset.theme = theme;

    const boot = document.getElementById('boot');
    if (!boot) return;
    const path = location.pathname;
    if (path === '/tray') {
      boot.remove();
      return;
    }

    const page = theme === 'light' ? '#f4f4f4' : '#292c2f';
    let cached = false;
    try {
      cached = localStorage.getItem('cairn.query-cache.v1') !== null;
    } catch (_error) {
      cached = false;
    }
    const isPrimaryBoot = path === '/' || path === '/app' || path.indexOf('/app/todo') === 0;
    if (!isPrimaryBoot || cached) {
      const card = theme === 'light' ? '#fbfbfb' : '#12161c';
      const bar = theme === 'light' ? 'rgba(0,0,0,0.08)' : 'rgba(255,255,255,0.09)';
      const border = theme === 'light' ? 'rgba(0,0,0,0.08)' : 'rgba(255,255,255,0.1)';
      boot.style.cssText = `position:fixed;inset:0;display:flex;align-items:center;justify-content:center;padding:24px;background:${page};z-index:0;pointer-events:none;transition:opacity .16s ease`;
      if (!isPrimaryBoot) {
        boot.innerHTML = `
          <div style="width:min(820px,100%);height:min(560px,80vh);border-radius:16px;background:${card};border:1px solid ${border};padding:24px;display:flex;flex-direction:column;gap:16px;animation:cairn-boot-reveal .14s ease .18s both">
            <div style="width:140px;height:18px;border-radius:6px;background:${bar}"></div>
            <div style="width:100%;height:56px;border-radius:12px;background:${bar}"></div>
            <div style="width:100%;height:56px;border-radius:12px;background:${bar}"></div>
            <div style="width:76%;height:56px;border-radius:12px;background:${bar}"></div>
          </div>
          <style>
            @keyframes cairn-boot-reveal { from { opacity: 0 } to { opacity: 1 } }
            @media (prefers-reduced-motion: reduce) { #boot > div { animation: none; opacity: 1 } }
          </style>`;
      }
      return;
    }
    const ink = theme === 'light' ? '#343633' : '#bbbab7';
    const meta = theme === 'light' ? '#5f6165' : '#b7bbc0';
    boot.style.cssText = `position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:32px;background:${page};z-index:0;transition:opacity .24s ease`;

    let locale = localStorage.getItem('cairn.locale') || localStorage.getItem('cairn-locale') || '';
    if (locale !== 'zh' && locale !== 'en') {
      locale = (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
    }

    const size = Math.max(160, Math.min(300, window.innerWidth - 96, window.innerHeight - 220));
    const d =
      'M-7 0 A7 7 0 0 1 7 0 A22 22 0 0 1 -37 0 A37 37 0 0 1 37 0 A52 52 0 0 1 -67 0 A67 67 0 0 1 67 0 A82 82 0 0 1 47.816 52.709';
    const caption = locale === 'zh' ? '正在连接…' : 'Connecting…';

    boot.innerHTML = `
      <svg width="${size}" height="${size}" viewBox="-105 -105 210 210" aria-hidden="true" style="overflow:visible;color:${ink}">
        <defs>
          <filter id="cairn-boot-ink" x="-10%" y="-10%" width="120%" height="120%" color-interpolation-filters="sRGB">
            <feTurbulence type="fractalNoise" baseFrequency="0.8" numOctaves="2" seed="7" result="warp" />
            <feDisplacementMap in="SourceGraphic" in2="warp" scale="1.6" xChannelSelector="R" yChannelSelector="G" result="rough" />
            <feTurbulence type="fractalNoise" baseFrequency="1.4" numOctaves="1" seed="2" result="grain" />
            <feColorMatrix in="grain" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 -3.2 2.55" result="holes" />
            <feComposite in="rough" in2="holes" operator="in" />
          </filter>
        </defs>
        <g filter="url(#cairn-boot-ink)">
          <path class="boot-path" d="${d}" pathLength="1" fill="none" stroke="currentColor" stroke-width="9" stroke-linecap="round" stroke-linejoin="round" />
        </g>
      </svg>
      <div style="display:flex;flex-direction:column;align-items:center;gap:8px">
        <span style="font-family:'Source Serif 4',Georgia,serif;font-size:20px;color:${ink}">Cairn</span>
        <span style="font-family:-apple-system,BlinkMacSystemFont,system-ui,sans-serif;font-size:13px;color:${meta}">${caption}</span>
      </div>
      <style>
        @keyframes cairn-boot-draw { from { stroke-dashoffset: 1 } to { stroke-dashoffset: 0 } }
        #boot .boot-path { stroke-dasharray: 1 1; animation: cairn-boot-draw 1.6s cubic-bezier(0.45, 0.05, 0.3, 1) both }
        @media (prefers-reduced-motion: reduce) { #boot .boot-path { animation: none; stroke-dashoffset: 0 } }
      </style>`;
  } catch {}
})();
