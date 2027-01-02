const root = document.querySelector('[data-library]');
if (root) {
  const all = (selector) => [...root.querySelectorAll(selector)];
  const zh = document.documentElement.lang.startsWith('zh');

  // Delegated click handler so DocsHeader's injected #open-baseline-modal never races
  const dialog = root.querySelector('#baseline-dialog');
  const closeBtn = root.querySelector('#close-baseline-modal');
  if (dialog) {
    document.addEventListener('click', (event) => {
      if (event.target instanceof Element && event.target.closest('#open-baseline-modal')) {
        dialog.showModal();
      }
    });
    closeBtn?.addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close();
    });
  }

  // Board tabs (Golden / MCP / Backlog)
  const boardTabs = all('[data-board-tab]');
  const boardPanels = all('[data-board-panel]');
  function switchBoardTab(name) {
    for (const tab of boardTabs)
      tab.setAttribute('aria-selected', String(tab.dataset.boardTab === name));
    for (const panel of boardPanels)
      panel.hidden = panel.dataset.boardPanel !== name;
  }
  for (const tab of boardTabs)
    tab.onclick = () => switchBoardTab(tab.dataset.boardTab);

  // Toast
  const toast = root.querySelector('#ev-toast');
  let toastTimer;
  function showToast(message) {
    if (!toast) return;
    toast.textContent = message;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.hidden = true;
    }, 2200);
  }

  // Parse embedded journey metadata
  let journeys = [];
  try {
    const raw = root.querySelector('#eval-journeys-data')?.textContent ?? '[]';
    journeys = JSON.parse(raw);
  } catch {}
  const journeyMap = new Map(journeys.map((g) => [g.id, g]));

  // Live snapshot index loaded from /eval-sessions/index.json
  let sessionIndex = {};
  let activeCaseId = journeys[0]?.id || 'G01';

  const cards = all('[data-golden-card]');
  const pills = all('[data-golden-filters] .board-pill');
  const keptCounter = root.querySelector('#golden-kept-count');
  const copyBtn = root.querySelector('#copy-golden-list');

  const stageId = root.querySelector('#stage-case-id');
  const stageTitle = root.querySelector('#stage-case-title');
  const stageStatus = root.querySelector('#stage-case-status');
  const stageStats = root.querySelector('#stage-case-stats');
  const stageTurns = root.querySelector('#stage-turns');
  const stageEnv = root.querySelector('#stage-env');
  const stageChips = root.querySelector('#stage-chips');
  const stageChecks = root.querySelector('#stage-checks');
  const stageCheckText = root.querySelector('#stage-check-text');
  const stageTrace = root.querySelector('#stage-trace');
  const standaloneLink = root.querySelector('#nr-open-standalone');
  const replayFrame = root.querySelector('#eval-native-frame');

  function badgeClass(status) {
    const s = String(status || '');
    if (/^pass/i.test(s)) return 'ev-b-pass';
    if (s.startsWith('环境阻塞')) return 'ev-b-fat';
    return 'ev-b-wait';
  }

  function railDurationOf(caseId) {
    const live = sessionIndex[caseId];
    if (live && typeof live.durationMs === 'number') {
      return `${Math.round(live.durationMs / 1000)}s`;
    }
    const raw = journeyMap.get(caseId)?.status ?? '';
    return raw.replace(/^(?:PASS|PARTIAL)\s*·\s*/i, '');
  }

  function statusLabelOf(caseId) {
    const live = sessionIndex[caseId];
    if (live) {
      const sec = typeof live.durationMs === 'number' ? `${Math.round(live.durationMs / 1000)}s` : '';
      const st = String(live.status || '').toUpperCase();
      return sec ? `${st} · ${sec}` : st;
    }
    return journeyMap.get(caseId)?.status ?? '';
  }

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderStage(caseId, switchFrame) {
    const id = String(caseId || 'G01').toUpperCase();
    const g = journeyMap.get(id);
    if (!g) return;
    activeCaseId = id;

    for (const c of cards) {
      const active = c.dataset.id === id;
      c.classList.toggle('is-active', active);
      c.setAttribute('aria-selected', String(active));
    }

    const live = sessionIndex[id];
    const stText = statusLabelOf(id);

    if (stageId) stageId.textContent = id;
    if (stageTitle) stageTitle.textContent = g.title;
    if (stageStatus) {
      stageStatus.textContent = stText;
      stageStatus.className = `ev-badge ${badgeClass(stText)}`;
    }
    if (standaloneLink) {
      standaloneLink.setAttribute('href', `/eval-viewer/index.html?case=${encodeURIComponent(id)}`);
    }

    if (stageStats) {
      if (live) {
        const sec = typeof live.durationMs === 'number' ? `${Math.round(live.durationMs / 1000)}s` : '-';
        const msgs = live.messageCount ?? 0;
        const tools = Array.isArray(live.toolCalls) ? live.toolCalls.length : (live.toolCount ?? 0);
        const workers = live.workerThreadCount ?? 0;
        const atts = live.attachmentCount ?? 0;
        stageStats.textContent = [
          live.model || 'codebuddy/hy4.1-flash',
          `${msgs} msgs`,
          workers ? `${workers} workers` : '',
          `${tools} tools`,
          atts ? `${atts} images` : '',
          sec,
        ]
          .filter(Boolean)
          .join(' · ');
      } else {
        stageStats.textContent = zh ? '加载中…' : 'Loading…';
      }
    }

    if (stageTurns) {
      stageTurns.innerHTML = (g.turns || [])
        .map(
          ([label, text]) =>
            `<div class="turn-row"><span class="turn-label">${esc(label)}</span><span class="turn-text">${esc(text)}</span></div>`,
        )
        .join('');
    }
    if (stageEnv) stageEnv.textContent = g.env || '';

    if (stageChips) {
      const liveTools = Array.isArray(live?.toolCalls) && live.toolCalls.length > 0 ? live.toolCalls : null;
      const list = liveTools ?? (g.chips || []).filter((ch) => ch.tool).map((ch) => ch.t);
      stageChips.textContent = list.length > 0
        ? `${zh ? '工具：' : 'Tools: '}${list.join(' · ')}`
        : '';
    }

    if (stageChecks) {
      const entries = Object.entries(live?.checks || {});
      stageChecks.innerHTML = entries
        .map(
          ([k, ok]) =>
            `<span class="wb-chk ${ok ? 'is-ok' : 'is-bad'}">${ok ? '✓' : '✗'} ${esc(k)}</span>`,
        )
        .join('');
    }

    if (stageCheckText) {
      stageCheckText.innerHTML = `<b>${zh ? '验收口径：' : 'Check: '}</b>${esc(g.check || '')}`;
    }

    if (stageTrace) {
      stageTrace.innerHTML = (g.trace || [])
        .map(
          ([tag, text]) =>
            `<li><span class="trace-tag">${esc(tag)}</span><span>${esc(text)}</span></li>`,
        )
        .join('');
    }

    if (switchFrame && replayFrame) {
      try {
        replayFrame.contentWindow?.postMessage({ caseId: id }, window.location.origin);
      } catch {
        replayFrame.setAttribute('src', `/eval-viewer/index.html?case=${encodeURIComponent(id)}`);
      }
    }
  }

  function syncRailFromIndex() {
    for (const c of cards) {
      const id = c.dataset.id;
      const st = statusLabelOf(id);
      const stEl = c.querySelector(`[data-rail-status="${id}"]`);
      const dotEl = c.querySelector(`[data-rail-dot="${id}"]`);
      if (stEl) stEl.textContent = railDurationOf(id);
      if (dotEl) {
        dotEl.classList.toggle('is-pass', /^pass/i.test(st));
        dotEl.classList.toggle('is-warn', !/^pass/i.test(st));
      }
      const bdEl = root.querySelector(`[data-bd-status="${id}"]`);
      if (bdEl) {
        bdEl.textContent = st;
        bdEl.className = `bd-status-text ${/^pass/i.test(st) ? 'is-pass' : 'is-warn'}`;
      }
    }
  }

  renderStage(activeCaseId, false);

  fetch(`/eval-sessions/index.json?t=${Date.now()}`)
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (!data || !Array.isArray(data.cases)) return;
      for (const c of data.cases) sessionIndex[c.caseId ?? c.id] = c;
      const passed = typeof data.passed === 'number' ? data.passed : data.passCount;
      const bdLatest = root.querySelector('#bd-label-latest');
      if (bdLatest && typeof passed === 'number') {
        bdLatest.textContent = `快照 (${passed}/${data.total})`;
      }
      const hintEl = document.querySelector('#sketch-hint-label');
      if (hintEl && typeof passed === 'number') {
        hintEl.textContent = `${passed}/${data.total}`;
      }
      syncRailFromIndex();
      renderStage(activeCaseId, false);
    })
    .catch(() => {});

  for (const card of cards) {
    card.addEventListener('click', (e) => {
      if (e.target instanceof Element && e.target.closest('.keep-toggle')) return;
      renderStage(card.dataset.id, true);
    });
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        renderStage(card.dataset.id, true);
      }
    });
  }

  function updateKeptCount() {
    const count = cards.filter((c) => c.dataset.kept === 'true').length;
    if (keptCounter) {
      keptCounter.textContent = zh
        ? `已保留 ${count} / ${cards.length}`
        : `Kept ${count} / ${cards.length}`;
    }
  }

  for (const pill of pills) {
    pill.onclick = () => {
      const cat = pill.dataset.cat;
      for (const p of pills) p.setAttribute('aria-pressed', String(p === pill));
      let firstVisible = null;
      for (const card of cards) {
        const show = cat === 'all' || card.dataset.cat === cat;
        card.hidden = !show;
        if (show && !firstVisible) firstVisible = card.dataset.id;
      }
      const activeCard = cards.find((c) => c.dataset.id === activeCaseId);
      if (activeCard?.hidden && firstVisible) renderStage(firstVisible, true);
    };
  }

  for (const btn of all('[data-keep-btn]')) {
    btn.onclick = (e) => {
      e.stopPropagation();
      const isKeep = btn.dataset.keepBtn === 'true';
      const card = btn.closest('[data-golden-card]');
      card.dataset.kept = String(isKeep);
      const [keepBtn, dropBtn] = [...card.querySelectorAll('[data-keep-btn]')];
      keepBtn.classList.toggle('is-keep', isKeep);
      keepBtn.setAttribute('aria-pressed', String(isKeep));
      dropBtn.classList.toggle('is-drop', !isKeep);
      dropBtn.setAttribute('aria-pressed', String(!isKeep));
      updateKeptCount();
    };
  }

  if (copyBtn) {
    copyBtn.onclick = async () => {
      const kept = [];
      const dropped = [];
      for (const c of cards) {
        const line = `- ${c.dataset.kept === 'true' ? '[保留]' : '[删除]'} ${c.dataset.id} ${c.dataset.title}`;
        if (c.dataset.kept === 'true') kept.push(line);
        else dropped.push(line);
      }
      const text = `Cairn Golden 真实旅程确认（${kept.length}/${cards.length} 保留）：\n${[...kept, ...dropped].join('\n')}`;
      try {
        await navigator.clipboard.writeText(text);
        showToast(zh ? `已复制 ${kept.length} 条保留清单` : `Copied ${kept.length} kept journeys`);
      } catch {
        window.prompt(zh ? '复制下方确认清单：' : 'Copy selection:', text);
      }
    };
  }

  const mcpRows = all('[data-mcp-row]');
  const mcpPills = all('[data-mcp-filters] .board-pill');
  const mcpSearch = root.querySelector('#mcp-search');
  let mcpFilter = 'all';

  function filterMcp() {
    const q = (mcpSearch?.value ?? '').trim().toLowerCase();
    for (const row of mcpRows) {
      let ok = true;
      if (mcpFilter === 'always' || mcpFilter === 'lazy') ok = row.dataset.tier === mcpFilter;
      else if (mcpFilter === 'shared') ok = row.dataset.shared === '1';
      else if (mcpFilter === 'fat') ok = row.dataset.fat === '1';
      if (ok && q) ok = row.dataset.search.includes(q);
      row.hidden = !ok;
    }
  }

  for (const pill of mcpPills) {
    pill.onclick = () => {
      mcpFilter = pill.dataset.filter;
      for (const p of mcpPills) p.setAttribute('aria-pressed', String(p === pill));
      filterMcp();
    };
  }
  if (mcpSearch) mcpSearch.oninput = filterMcp;
}
