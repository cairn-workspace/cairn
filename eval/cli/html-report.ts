import type {
  EvalCaseOutcome,
  EvalRunReport,
  EvalTrajectory,
  EvalTrialSummary,
  SplitSummary,
} from './index.js';

export interface EvalComparisonSummary {
  suite: string;
  baselineSha: string;
  currentSha: string;
  baselinePassRate: number;
  currentPassRate: number;
  passRateDelta: number;
  baselinePassAt1?: number;
  currentPassAt1?: number;
  passAt1Delta?: number;
  baselinePassAll?: number;
  currentPassAll?: number;
  passAllDelta?: number;
  baselineRepeats?: number;
  currentRepeats?: number;
  regressionsCount: number;
  improvementsCount: number;
  infraErrorsCount: number;
  hasRegression: boolean;
  regressions: Array<{ id: string; from: string; to: string; reasons: string[] }>;
  improvements: Array<{ id: string; from: string; to: string }>;
}

const DARK_THEME_VARS = `--bg:#0c0d10;--surface:#12141a;--surface-subtle:#181b22;--surface-hover:#1e222b;--ink:#f2f4f8;--ink-2:#c6cbd6;--muted:#949cb0;--line:#232732;--line-strong:#373d4e;--accent:#60a5fa;--accent-ink:#090c12;--accent-soft:rgba(96,165,250,0.09);--accent-line:rgba(96,165,250,0.34);--code-bg:#1b1f29;--code-ink:#dce3f0;--bar-track:#232732;--ok:#4ade80;--warn:#fbbf24;--bad:#f87171;--dot-muted:#8b93a5;`;

const REPORT_STYLES = `
  :root {
    --bg:#fafafa;--surface:#ffffff;--surface-subtle:#f4f4f6;--surface-hover:#efeff2;
    --ink:#111215;--ink-2:#3a3f4b;--muted:#555c6e;--line:#e4e4e8;--line-strong:#c9cbd4;
    --accent:#1d4ed8;--accent-ink:#ffffff;--accent-soft:rgba(29,78,216,0.06);--accent-line:rgba(29,78,216,0.28);
    --code-bg:#f1f2f6;--code-ink:#1c2029;--bar-track:#e4e4e8;
    --ok:#166534;--warn:#9a4406;--bad:#b91c1c;--dot-muted:#767d8e;
    --font-sans:-apple-system,BlinkMacSystemFont,"PingFang SC","Noto Sans CJK SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;
    --font-mono:"SF Mono","JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;
    --radius:4px;
  }
  @media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { ${DARK_THEME_VARS} } }
  :root[data-theme="dark"] { ${DARK_THEME_VARS} }
  *,*::before,*::after { box-sizing:border-box; }
  html { -webkit-font-smoothing:antialiased; -moz-osx-font-smoothing:grayscale; }
  body { margin:0; background:var(--bg); color:var(--ink); font-family:var(--font-sans); font-size:14px; line-height:1.6; }
  code,.num { font-family:var(--font-mono); }
  code { font-size:12px; background:var(--code-bg); color:var(--code-ink); padding:1px 5px; border-radius:3px; border:1px solid var(--line); word-break:break-word; }
  .num { font-variant-numeric:tabular-nums; font-feature-settings:"tnum" 1; white-space:nowrap; }
  .topbar { position:sticky; top:0; z-index:20; background:var(--bg); border-bottom:1px solid var(--line); }
  .topbar-inner { max-width:1120px; margin:0 auto; padding:0 24px; height:50px; display:flex; align-items:center; justify-content:space-between; gap:16px; }
  .brand { display:flex; align-items:center; gap:10px; font-size:13px; font-weight:600; color:var(--ink); min-width:0; }
  .brand-mark { width:8px; height:8px; background:var(--accent); flex-shrink:0; }
  .brand-meta { color:var(--muted); font-family:var(--font-mono); font-size:11.5px; font-weight:400; padding-left:10px; border-left:1px solid var(--line); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .theme-btn { appearance:none; background:var(--surface); border:1px solid var(--line-strong); color:var(--ink); font-family:var(--font-mono); font-size:11.5px; padding:5px 10px; border-radius:var(--radius); cursor:pointer; white-space:nowrap; }
  .theme-btn:hover { border-color:var(--accent); color:var(--accent); }
  .wrap { max-width:1120px; margin:0 auto; padding:36px 24px 72px; }
  .doc-header { padding-bottom:24px; border-bottom:1px solid var(--line); }
  .doc-kicker { font-family:var(--font-mono); font-size:11.5px; letter-spacing:0.08em; text-transform:uppercase; color:var(--accent); margin:0 0 10px; display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
  .doc-kicker .sep { color:var(--line-strong); }
  .doc-kicker .sub { color:var(--muted); }
  h1 { margin:0 0 12px; font-size:28px; font-weight:700; line-height:1.25; letter-spacing:-0.02em; color:var(--ink); }
  .meta-row { display:flex; flex-wrap:wrap; gap:8px 18px; color:var(--muted); font-size:12.5px; }
  .meta-item { display:inline-flex; align-items:center; gap:6px; }
  .kpis { margin-top:24px; display:grid; grid-template-columns:repeat(5,minmax(0,1fr)); border:1px solid var(--line); border-radius:var(--radius); background:var(--surface); }
  .kpi { padding:16px 18px; border-right:1px solid var(--line); }
  .kpi:last-child { border-right:none; }
  .kpi-lbl { font-family:var(--font-mono); font-size:11px; text-transform:uppercase; letter-spacing:0.04em; color:var(--muted); }
  .kpi-val { margin-top:6px; font-size:26px; font-weight:700; line-height:1.15; color:var(--ink); }
  .section { margin-top:40px; }
  .sec-head { display:flex; flex-wrap:wrap; align-items:baseline; justify-content:space-between; gap:12px; padding-bottom:10px; margin-bottom:16px; border-bottom:1px solid var(--line); }
  .sec-title { display:flex; align-items:baseline; gap:12px; }
  .sec-num { font-family:var(--font-mono); font-size:12.5px; font-weight:600; color:var(--accent); }
  h2 { margin:0; font-size:18px; font-weight:700; letter-spacing:-0.015em; color:var(--ink); }
  .sec-meta { font-size:12px; color:var(--muted); }
  .table-wrap { border:1px solid var(--line); border-radius:var(--radius); background:var(--surface); overflow-x:auto; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  thead th { text-align:left; font-family:var(--font-mono); font-size:11px; font-weight:600; text-transform:uppercase; letter-spacing:0.04em; color:var(--muted); background:var(--surface-subtle); padding:10px 14px; border-bottom:1px solid var(--line); white-space:nowrap; }
  tbody td { padding:11px 14px; border-bottom:1px solid var(--line); vertical-align:top; color:var(--ink-2); }
  tbody tr:last-child td { border-bottom:none; }
  tbody tr.row-split td { background:var(--surface-subtle); }
  td strong { color:var(--ink); font-weight:600; }
  .tone-accent { color:var(--accent); }
  .tone-ok { color:var(--ok); }
  .tone-warn { color:var(--warn); }
  .tone-bad { color:var(--bad); }
  .tone-muted { color:var(--muted); }
  .bar-cell { display:inline-flex; align-items:center; gap:10px; min-width:172px; }
  .pass-bar { display:block; flex-shrink:0; }
  .bar-pct { font-size:12px; color:var(--ink); font-weight:600; min-width:44px; }
  .status { display:inline-flex; align-items:center; gap:6px; font-family:var(--font-mono); font-size:11.5px; font-weight:600; color:var(--ink); white-space:nowrap; }
  .dot { width:6px; height:6px; border-radius:50%; display:inline-block; flex-shrink:0; }
  .dot.ok { background:var(--ok); }
  .dot.warn { background:var(--warn); }
  .dot.bad { background:var(--bad); }
  .dot.muted { background:var(--dot-muted); }
  .tag { display:inline-flex; align-items:center; gap:6px; font-family:var(--font-mono); font-size:11px; padding:2px 7px; border:1px solid var(--line-strong); border-radius:3px; color:var(--ink-2); background:var(--surface-subtle); white-space:nowrap; }
  .tag-cal { font-family:var(--font-sans); font-size:12px; color:var(--ink); }
  .delta { display:inline-block; font-size:12px; font-weight:600; padding:1px 6px; border-radius:3px; border:1px solid var(--line-strong); background:var(--surface-subtle); }
  .delta-up { color:var(--ok); }
  .delta-down { color:var(--bad); }
  .delta-flat { color:var(--muted); }
  .cmp-regressions { margin-top:12px; border:1px solid var(--line); border-radius:var(--radius); background:var(--surface); padding:10px 14px; }
  .cmp-regressions summary { cursor:pointer; font-weight:600; font-size:13px; color:var(--bad); }
  .controls { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:10px; margin-bottom:14px; }
  .filter-group { display:flex; flex-wrap:wrap; gap:6px; }
  .btn { appearance:none; background:var(--surface); color:var(--ink); border:1px solid var(--line-strong); border-radius:var(--radius); padding:6px 11px; cursor:pointer; font-family:var(--font-mono); font-size:12px; }
  .btn:hover { background:var(--surface-hover); border-color:var(--accent); }
  .btn.active { background:var(--accent); border-color:var(--accent); color:var(--accent-ink); }
  .search-input { background:var(--surface); color:var(--ink); border:1px solid var(--line-strong); border-radius:var(--radius); padding:6px 10px; min-width:240px; flex:1 1 240px; max-width:360px; font-size:13px; }
  .search-input::placeholder { color:var(--muted); }
  .search-input:focus { outline:2px solid var(--accent); outline-offset:-1px; }
  .case-id { display:inline-block; max-width:220px; }
  .diag-cell { min-width:260px; max-width:440px; }
  .case-details { width:100%; }
  .case-summary { cursor:pointer; color:var(--ink); font-size:12.5px; list-style-position:outside; word-break:break-word; }
  .case-summary.is-muted { color:var(--muted); }
  .case-summary:hover { color:var(--accent); }
  .detail-panel { margin-top:8px; padding:10px 12px; border:1px solid var(--line); border-left:2px solid var(--accent); border-radius:var(--radius); background:var(--surface-subtle); font-size:12.5px; }
  .diag-meta { display:grid; grid-template-columns:repeat(auto-fit,minmax(110px,1fr)); gap:6px 12px; padding-bottom:8px; border-bottom:1px solid var(--line); margin-bottom:8px; }
  .diag-kv { display:flex; flex-direction:column; gap:2px; font-size:11.5px; color:var(--muted); }
  .diag-kv span:last-child { color:var(--ink); font-weight:500; }
  .diag-section + .diag-section { margin-top:10px; padding-top:8px; border-top:1px solid var(--line); }
  .diag-title { font-family:var(--font-mono); font-size:11px; text-transform:uppercase; letter-spacing:0.04em; color:var(--accent); font-weight:600; margin-bottom:4px; }
  .diag-sub { font-weight:600; color:var(--ink); margin:6px 0 3px; font-size:12px; }
  .diag-list { margin:4px 0 0; padding-left:16px; color:var(--ink-2); }
  .diag-list li { margin:3px 0; word-break:break-word; }
  .diag-muted { color:var(--muted); font-size:12px; }
  .empty-row td { text-align:center; color:var(--muted); padding:24px 14px; }
  .doc-foot { margin-top:48px; padding-top:16px; border-top:1px solid var(--line); display:flex; flex-wrap:wrap; justify-content:space-between; gap:8px; font-family:var(--font-mono); font-size:11.5px; color:var(--muted); }
  @media (max-width: 820px) {
    .kpis { grid-template-columns:repeat(2,minmax(0,1fr)); }
    .kpi { border-bottom:1px solid var(--line); }
    .kpi:nth-child(2n) { border-right:none; }
    .kpi:last-child { border-right:none; border-bottom:none; grid-column:1 / -1; }
    .brand-meta { display:none; }
  }
`;

export function escapeHtml(raw: unknown): string {
  return String(raw ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function pct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function barTone(rate: number): string {
  if (rate >= 0.85) return 'var(--ok)';
  if (rate >= 0.5) return 'var(--warn)';
  return 'var(--bad)';
}

function renderPassBarSvg(rate: number): string {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(rate) ? rate : 0));
  const fillWidth = clamped > 0 ? Math.max(3, Math.round(clamped * 120)) : 0;
  const label = pct(clamped);
  return `<div class="bar-cell"><svg class="pass-bar" viewBox="0 0 120 8" width="120" height="8" role="img" aria-label="通过率 ${escapeHtml(label)}"><rect x="0" y="1" width="120" height="6" rx="2" fill="var(--bar-track)" />${fillWidth > 0 ? `<rect x="0" y="1" width="${fillWidth}" height="6" rx="2" fill="${barTone(clamped)}" />` : ''}</svg><span class="num bar-pct">${escapeHtml(label)}</span></div>`;
}

function calibrationTag(rate: number): { label: string; dot: string } {
  if (rate >= 0.9) return { label: '饱和 → 迁入回归并升难度', dot: 'ok' };
  if (rate >= 0.4) return { label: '能力区分区 → 推进 RSI 修复', dot: 'warn' };
  return { label: '低分区 → 核查根因并补阶梯题', dot: 'bad' };
}

function verdictDot(verdict: string): string {
  if (verdict === 'PASS') return 'ok';
  if (verdict === 'FAIL') return 'bad';
  if (verdict === 'INFRA_ERROR') return 'warn';
  return 'muted';
}

function clipText(raw: string, max = 180): string {
  return raw.length > max ? `${raw.slice(0, max)}…` : raw;
}

function aggregateRuns(runs: readonly EvalRunReport[]) {
  let total = 0;
  let pass = 0;
  let fail = 0;
  let infraError = 0;
  let livePass = 0;
  let liveCompleted = 0;
  for (const r of runs) {
    total += r.counts.total;
    pass += r.counts.pass;
    fail += r.counts.fail;
    infraError += r.counts.infraError;
    if (r.mode === 'live') {
      livePass += r.counts.pass;
      liveCompleted += r.counts.pass + r.counts.fail;
    }
  }
  const completed = pass + fail;
  return {
    total,
    pass,
    fail,
    infraError,
    passRate: completed > 0 ? pass / completed : 0,
    livePassRate: liveCompleted > 0 ? livePass / liveCompleted : 0,
    liveCompleted,
  };
}

function formatRepeatBadge(meta: Record<string, unknown> | undefined): string {
  if (!meta) return '';
  const repeats = typeof meta.repeats === 'number' && meta.repeats > 1 ? meta.repeats : undefined;
  const passAt1 = typeof meta.passAt1 === 'number' ? meta.passAt1 : undefined;
  const passAll = typeof meta.passAll === 'number' ? meta.passAll : undefined;
  if (passAt1 === undefined && passAll === undefined) return '';
  const parts: string[] = [];
  if (passAt1 !== undefined) parts.push(`pass@1 ${pct(passAt1)}`);
  if (passAll !== undefined) parts.push(`pass^${repeats ?? 1} ${pct(passAll)}`);
  return ` <span class="tag">${escapeHtml(parts.join(' · '))}</span>`;
}

function renderSplitRow(
  name: string,
  mode: string,
  s: SplitSummary,
  isSplit = false,
  meta?: Record<string, unknown>,
): string {
  return `<tr${isSplit ? ' class="row-split"' : ''}>
    <td><strong>${escapeHtml(name)}</strong>${isSplit ? '' : formatRepeatBadge(meta)}</td>
    <td><span class="tag">${escapeHtml(mode)}</span></td>
    <td class="num">${s.total}</td>
    <td class="num tone-ok">${s.pass}</td>
    <td class="num ${s.fail > 0 ? 'tone-bad' : 'tone-muted'}">${s.fail}</td>
    <td class="num ${s.infraError > 0 ? 'tone-warn' : 'tone-muted'}">${s.infraError}</td>
    <td>${renderPassBarSvg(s.passRate)}</td>
  </tr>`;
}

function renderTrajectorySummary(t: EvalTrajectory): string {
  const parts: string[] = [
    `<div class="diag-kv"><span>Owner Interruptions</span><span class="num">${t.ownerInterruptions}</span></div>`,
  ];
  if (t.toolCalls.length > 0) {
    const items = t.toolCalls
      .map((tc) => {
        const err = tc.isError ? ' <span class="tone-bad">[ERR]</span>' : '';
        const res = tc.result ? ` — <code>${escapeHtml(clipText(tc.result, 140))}</code>` : '';
        return `<li><code>${escapeHtml(tc.name)}</code>${err}${res}</li>`;
      })
      .join('');
    parts.push(
      `<div class="diag-block"><div class="diag-sub">Tool Calls (${t.toolCalls.length})</div><ul class="diag-list">${items}</ul></div>`,
    );
  }
  if (t.createdTodos.length > 0) {
    const items = t.createdTodos
      .map(
        (td) =>
          `<li><code>${escapeHtml(td.project)}</code> · ${escapeHtml(td.title)} <span class="tag">${escapeHtml(td.phase)}</span></li>`,
      )
      .join('');
    parts.push(
      `<div class="diag-block"><div class="diag-sub">Created Todos (${t.createdTodos.length})</div><ul class="diag-list">${items}</ul></div>`,
    );
  }
  if (t.replyTexts.length > 0) {
    const items = t.replyTexts.map((r) => `<li>${escapeHtml(clipText(r, 200))}</li>`).join('');
    parts.push(
      `<div class="diag-block"><div class="diag-sub">Replies (${t.replyTexts.length})</div><ul class="diag-list">${items}</ul></div>`,
    );
  }
  const questions = [...t.askQuestions, ...t.plainQuestions];
  if (questions.length > 0) {
    const items = questions.map((q) => `<li>${escapeHtml(clipText(q, 180))}</li>`).join('');
    parts.push(
      `<div class="diag-block"><div class="diag-sub">Questions (${questions.length})</div><ul class="diag-list">${items}</ul></div>`,
    );
  }
  return `<div class="diag-section"><div class="diag-title">Trajectory Summary</div>${parts.join('')}</div>`;
}

function renderTrialsSummary(trials: readonly EvalTrialSummary[]): string {
  const items = trials
    .map((tr) => {
      const state = tr.incomplete ? 'INFRA_ERROR' : tr.passed ? 'PASS' : 'FAIL';
      const detail = tr.failures.length > 0 ? `: ${escapeHtml(tr.failures.join(' | '))}` : '';
      return `<li><span class="num">#${tr.repeatIndex}</span> <span class="status"><span class="dot ${verdictDot(state)}"></span>${escapeHtml(state)}</span>${detail}</li>`;
    })
    .join('');
  return `<div class="diag-section"><div class="diag-title">Repeats (${trials.length})</div><ul class="diag-list">${items}</ul></div>`;
}

function renderCaseDetails(c: EvalCaseOutcome): string {
  const tokens = c.tokens !== undefined ? String(c.tokens) : '—';
  const wall = c.wallMs !== undefined ? `${c.wallMs}ms` : '—';
  const hasReasons = c.reasons.length > 0;
  const preview = hasReasons
    ? clipText(c.reasons[0] ?? '', 84) + (c.reasons.length > 1 ? ` (+${c.reasons.length - 1})` : '')
    : c.trajectory
      ? `详情 · ${c.trajectory.toolCalls.length} tool call(s)`
      : '查看详情';

  const reasonsHtml = hasReasons
    ? `<div class="diag-section"><div class="diag-title">Reasons (${c.reasons.length})</div><ul class="diag-list">${c.reasons
        .map((r) => `<li><code>${escapeHtml(r)}</code></li>`)
        .join('')}</ul></div>`
    : '<div class="diag-section"><div class="diag-muted">无失败原因</div></div>';

  const repeatsHtml = c.repeats
    ? `<div class="diag-kv"><span>Repeats</span><span class="num">${c.repeats.passed}/${c.repeats.total} (${pct(c.repeats.passRate)})</span></div>`
    : '';

  const trajectoryHtml = c.trajectory ? renderTrajectorySummary(c.trajectory) : '';
  const trialsHtml = c.trials && c.trials.length > 0 ? renderTrialsSummary(c.trials) : '';

  return `<details class="case-details">
    <summary class="case-summary${hasReasons ? '' : ' is-muted'}"><span class="summary-text">${escapeHtml(preview)}</span></summary>
    <div class="detail-panel">
      <div class="diag-meta">
        <div class="diag-kv"><span>Split</span><span>${escapeHtml(c.split ?? '—')}</span></div>
        <div class="diag-kv"><span>Category</span><span>${escapeHtml(c.category ?? '—')}</span></div>
        <div class="diag-kv"><span>Tokens</span><span class="num">${escapeHtml(tokens)}</span></div>
        <div class="diag-kv"><span>Wall</span><span class="num">${escapeHtml(wall)}</span></div>
        ${repeatsHtml}
      </div>
      ${reasonsHtml}
      ${trajectoryHtml}
      ${trialsHtml}
    </div>
  </details>`;
}

function formatComparisonSpread(
  passAt1: number | undefined,
  passAll: number | undefined,
  repeats: number | undefined,
): string {
  if (passAt1 === undefined && passAll === undefined) return '';
  const parts: string[] = [];
  if (passAt1 !== undefined) parts.push(`pass@1 ${pct(passAt1)}`);
  if (passAll !== undefined) parts.push(`pass^${repeats ?? 1} ${pct(passAll)}`);
  return `<div class="sec-meta">${escapeHtml(parts.join(' · '))}</div>`;
}

function renderComparisonSection(
  comparisons: readonly EvalComparisonSummary[],
  secNum: string,
): string {
  const rows = comparisons
    .map((cmp) => {
      const sign = cmp.passRateDelta >= 0 ? '+' : '';
      const delta = `${sign}${(cmp.passRateDelta * 100).toFixed(1)}%`;
      const deltaCls =
        cmp.passRateDelta > 0 ? 'delta-up' : cmp.passRateDelta < 0 ? 'delta-down' : 'delta-flat';
      const baseSpread = formatComparisonSpread(
        cmp.baselinePassAt1,
        cmp.baselinePassAll,
        cmp.baselineRepeats,
      );
      const currSpread = formatComparisonSpread(
        cmp.currentPassAt1,
        cmp.currentPassAll,
        cmp.currentRepeats,
      );
      return `<tr>
        <td><strong>${escapeHtml(cmp.suite)}</strong></td>
        <td class="num"><code>${escapeHtml(cmp.baselineSha.slice(0, 9))}</code></td>
        <td class="num"><code>${escapeHtml(cmp.currentSha.slice(0, 9))}</code></td>
        <td class="num">${escapeHtml(pct(cmp.baselinePassRate))}${baseSpread}</td>
        <td class="num">${escapeHtml(pct(cmp.currentPassRate))}${currSpread}</td>
        <td class="num"><span class="delta ${deltaCls}">${escapeHtml(delta)}</span></td>
        <td class="num ${cmp.improvementsCount > 0 ? 'tone-ok' : 'tone-muted'}">${cmp.improvementsCount}</td>
        <td class="num ${cmp.regressionsCount > 0 ? 'tone-bad' : 'tone-muted'}">${cmp.regressionsCount}</td>
      </tr>`;
    })
    .join('\n');

  const regItems = comparisons.flatMap((cmp) =>
    cmp.regressions.map(
      (reg) =>
        `<li><code>${escapeHtml(cmp.suite)}/${escapeHtml(reg.id)}</code> <span class="tag">${escapeHtml(reg.from)} → ${escapeHtml(reg.to)}</span> ${reg.reasons.length > 0 ? `<code>${escapeHtml(reg.reasons.join(' | '))}</code>` : ''}</li>`,
    ),
  );
  const regBlock =
    regItems.length > 0
      ? `<details class="cmp-regressions"><summary>查看退化明细 (${regItems.length})</summary><ul class="diag-list">${regItems.join('')}</ul></details>`
      : '';

  return `<section class="section">
    <div class="sec-head">
      <div class="sec-title"><span class="sec-num">${escapeHtml(secNum)}</span><h2>基线对照（Baseline vs Current）</h2></div>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Suite</th><th>Base SHA</th><th>Curr SHA</th><th>Base Pass</th><th>Curr Pass</th><th>Delta</th><th>改进</th><th>退化</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    ${regBlock}
  </section>`;
}

export function suiteDisplayLabel(suite: string): string {
  switch (suite) {
    case 'coordinator':
    case 'behavior':
      return '总管调度 (Coordinator)';
    case 'smoke':
      return '总管调度烟测 (Coordinator / smoke)';
    case 'memory':
      return '记忆系统 (Memory)';
    case 'worker-tools':
      return 'Worker 工具执行 (Worker Tools)';
    case 'self-evolution':
      return '自我进化 (Self-Evolution)';
    case 'reply-drawing':
      return '画图回复 (Reply Drawing)';
    case 'suggest-replies':
      return '快捷回复 (Suggest Replies)';
    case 'connectors-mcp':
      return '连接器与 MCP (Connectors & MCP)';
    case 'delivery-and-channels':
      return '交付与多渠道触发 (Delivery & Channels)';
    default:
      return suite;
  }
}

export function renderHtmlReport(opts: {
  title?: string;
  runs: EvalRunReport[];
  comparisons?: EvalComparisonSummary[];
}): string {
  const title = opts.title || 'Cairn 评测基线报告';
  const runs = opts.runs;
  const agg = aggregateRuns(runs);
  const shas = [...new Set(runs.map((r) => r.gitSha.slice(0, 9)))].join(', ') || '-';
  const suitesLabel =
    [...new Set(runs.map((r) => suiteDisplayLabel(r.suite)))].join(' · ') || 'eval';
  const models =
    [...new Set(runs.map((r) => r.model).filter(Boolean))].join(', ') || 'deterministic';
  const generatedAt = new Date().toISOString();

  const suiteRows = runs
    .flatMap((r) => {
      const label = suiteDisplayLabel(r.suite);
      const rows = [renderSplitRow(label, r.mode, r.counts, false, r.meta)];
      if (r.splits) {
        for (const [sp, spSum] of Object.entries(r.splits)) {
          rows.push(renderSplitRow(`↳ ${label} [${sp}]`, 'split', spSum, true));
        }
      }
      return rows;
    })
    .join('\n');

  const catMap = new Map<string, { pass: number; fail: number; infra: number; total: number }>();
  for (const r of runs) {
    const label = suiteDisplayLabel(r.suite);
    for (const c of r.cases) {
      const key = `${label} / ${c.category || 'general'}`;
      const cur = catMap.get(key) ?? { pass: 0, fail: 0, infra: 0, total: 0 };
      cur.total += 1;
      if (c.verdict === 'PASS') cur.pass += 1;
      else if (c.verdict === 'FAIL') cur.fail += 1;
      else if (c.verdict === 'INFRA_ERROR') cur.infra += 1;
      catMap.set(key, cur);
    }
  }
  const catRows = [...catMap.entries()]
    .map(([key, v]) => {
      const comp = v.pass + v.fail;
      const rate = comp > 0 ? v.pass / comp : 0;
      const tag = calibrationTag(rate);
      return `<tr>
        <td><strong>${escapeHtml(key)}</strong></td>
        <td class="num">${v.pass} / ${v.total}${v.infra > 0 ? ` <span class="tone-warn">(${v.infra} infra)</span>` : ''}</td>
        <td>${renderPassBarSvg(rate)}</td>
        <td><span class="tag tag-cal"><span class="dot ${tag.dot}"></span>${escapeHtml(tag.label)}</span></td>
      </tr>`;
    })
    .join('\n');

  const hasCmp = Boolean(opts.comparisons && opts.comparisons.length > 0);
  const cmpSection = hasCmp ? renderComparisonSection(opts.comparisons ?? [], '03') : '';
  const casesSecNum = hasCmp ? '04' : '03';

  const allCases: Array<{ suite: string; c: EvalCaseOutcome }> = runs.flatMap((r) =>
    r.cases.map((c) => ({ suite: r.suite, c })),
  );
  const caseRows = allCases
    .map(({ suite, c }) => {
      const reasonsFlat = c.reasons.length > 0 ? c.reasons.join(' | ') : '';
      const tokens = c.tokens !== undefined ? String(c.tokens) : '—';
      const wall = c.wallMs !== undefined ? `${c.wallMs}ms` : '—';
      const suiteLabel = suiteDisplayLabel(suite);
      const searchText =
        `${suite} ${suiteLabel} ${c.id} ${c.split ?? ''} ${c.category ?? ''} ${reasonsFlat}`.toLowerCase();
      return `<tr data-verdict="${escapeHtml(c.verdict)}" data-text="${escapeHtml(searchText)}">
        <td>${escapeHtml(suiteLabel)}</td>
        <td><code class="case-id">${escapeHtml(c.id)}</code></td>
        <td>${escapeHtml(c.split ?? '—')}</td>
        <td>${escapeHtml(c.category ?? '—')}</td>
        <td><span class="status"><span class="dot ${verdictDot(c.verdict)}"></span>${escapeHtml(c.verdict)}</span></td>
        <td class="diag-cell">${renderCaseDetails(c)}</td>
        <td class="num">${escapeHtml(tokens)}</td>
        <td class="num">${escapeHtml(wall)}</td>
      </tr>`;
    })
    .join('\n');

  const kpiRate = agg.liveCompleted > 0 ? pct(agg.livePassRate) : pct(agg.passRate);
  const kpiRateLabel =
    agg.liveCompleted > 0
      ? `实测通过率 (${agg.liveCompleted} 有效)`
      : `总通过率 (${agg.pass + agg.fail} 有效)`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>${REPORT_STYLES}</style>
</head>
<body>
<header class="topbar">
  <div class="topbar-inner">
    <div class="brand">
      <span class="brand-mark" aria-hidden="true"></span>
      <span>Cairn Eval</span>
      <span class="brand-meta">${escapeHtml(suitesLabel)} · ${escapeHtml(shas)}</span>
    </div>
    <button id="themeToggle" class="theme-btn" type="button" aria-label="切换浅色或深色主题">深色模式</button>
  </div>
</header>
<main class="wrap">
  <div class="doc-header">
    <div class="doc-kicker">
      <span>CAIRN EVAL</span>
      <span class="sep">/</span>
      <span class="sub">${escapeHtml(suitesLabel)}</span>
    </div>
    <h1>${escapeHtml(title)}</h1>
    <div class="meta-row">
      <span class="meta-item">Git SHA <code>${escapeHtml(shas)}</code></span>
      <span class="meta-item">Model <code>${escapeHtml(models)}</code></span>
      <span class="meta-item">Generated <span class="num">${escapeHtml(generatedAt)}</span></span>
    </div>
    <div class="kpis">
      <div class="kpi"><div class="kpi-lbl">总检查项</div><div class="kpi-val num">${agg.total}</div></div>
      <div class="kpi"><div class="kpi-lbl">${escapeHtml(kpiRateLabel)}</div><div class="kpi-val num tone-accent">${escapeHtml(kpiRate)}</div></div>
      <div class="kpi"><div class="kpi-lbl">PASS</div><div class="kpi-val num tone-ok">${agg.pass}</div></div>
      <div class="kpi"><div class="kpi-lbl">FAIL (真能力缺陷)</div><div class="kpi-val num ${agg.fail > 0 ? 'tone-bad' : 'tone-muted'}">${agg.fail}</div></div>
      <div class="kpi"><div class="kpi-lbl">INFRA_ERROR (排除计分)</div><div class="kpi-val num ${agg.infraError > 0 ? 'tone-warn' : 'tone-muted'}">${agg.infraError}</div></div>
    </div>
  </div>
  <section class="section">
    <div class="sec-head"><div class="sec-title"><span class="sec-num">01</span><h2>各套件总览（含 Dev / Holdout 盲测拆分）</h2></div></div>
    <div class="table-wrap"><table><thead><tr><th>Suite / Split</th><th>Mode</th><th>Total</th><th>PASS</th><th>FAIL</th><th>INFRA</th><th>Pass Rate</th></tr></thead><tbody>${suiteRows}</tbody></table></div>
  </section>
  <section class="section">
    <div class="sec-head"><div class="sec-title"><span class="sec-num">02</span><h2>能力维度拆解与难度校准建议</h2></div></div>
    <div class="table-wrap"><table><thead><tr><th>Suite / Category</th><th>Passed / Total</th><th>Pass Rate</th><th>难度校准建议</th></tr></thead><tbody>${catRows}</tbody></table></div>
  </section>
  ${cmpSection}
  <section class="section">
    <div class="sec-head">
      <div class="sec-title"><span class="sec-num">${escapeHtml(casesSecNum)}</span><h2>明细浏览器（${allCases.length} 项）</h2></div>
      <span id="visibleCount" class="sec-meta num">显示 ${allCases.length} / ${allCases.length} 项</span>
    </div>
    <div class="controls">
      <div class="filter-group" role="group" aria-label="按 Verdict 筛选">
        <button class="btn active" type="button" data-filter="ALL" aria-pressed="true">ALL (${allCases.length})</button>
        <button class="btn" type="button" data-filter="FAIL" aria-pressed="false">FAIL (${agg.fail})</button>
        <button class="btn" type="button" data-filter="PASS" aria-pressed="false">PASS (${agg.pass})</button>
        <button class="btn" type="button" data-filter="INFRA_ERROR" aria-pressed="false">INFRA_ERROR (${agg.infraError})</button>
      </div>
      <input id="q" class="search-input" type="search" placeholder="搜索 case ID / 分类 / 失败原因..." aria-label="搜索用例" />
    </div>
    <div class="table-wrap"><table><thead><tr><th>Suite</th><th>Case ID</th><th>Split</th><th>Category</th><th>Verdict</th><th>Diagnostics</th><th>Tokens</th><th>Wall</th></tr></thead><tbody id="rows">${caseRows}<tr id="emptyRow" class="empty-row" hidden><td colspan="8">当前筛选条件下无匹配用例。</td></tr></tbody></table></div>
  </section>
  <footer class="doc-foot"><span>Cairn Eval Report · Swiss Editorial Layout</span><span>Self-contained offline HTML · ${escapeHtml(generatedAt)}</span></footer>
</main>
<script>
(function () {
  var root = document.documentElement;
  var toggleBtn = document.getElementById('themeToggle');
  var mq = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
  function currentTheme() {
    var attr = root.getAttribute('data-theme');
    if (attr === 'dark' || attr === 'light') return attr;
    return mq && mq.matches ? 'dark' : 'light';
  }
  function syncThemeLabel() {
    if (!toggleBtn) return;
    var mode = currentTheme();
    toggleBtn.textContent = mode === 'dark' ? '浅色模式' : '深色模式';
    toggleBtn.setAttribute('aria-pressed', mode === 'dark' ? 'true' : 'false');
  }
  if (toggleBtn) {
    toggleBtn.addEventListener('click', function () {
      root.setAttribute('data-theme', currentTheme() === 'dark' ? 'light' : 'dark');
      syncThemeLabel();
    });
  }
  if (mq && mq.addEventListener) mq.addEventListener('change', syncThemeLabel);
  syncThemeLabel();

  var active = 'ALL';
  var rows = Array.prototype.slice.call(document.querySelectorAll('#rows tr[data-verdict]'));
  var q = document.getElementById('q');
  var visibleCount = document.getElementById('visibleCount');
  var emptyRow = document.getElementById('emptyRow');
  var filterBtns = Array.prototype.slice.call(document.querySelectorAll('.btn[data-filter]'));
  function applyFilter() {
    var term = q ? (q.value || '').trim().toLowerCase() : '';
    var shown = 0;
    for (var i = 0; i < rows.length; i += 1) {
      var tr = rows[i];
      var okVerdict = active === 'ALL' || tr.getAttribute('data-verdict') === active;
      var okText = !term || (tr.getAttribute('data-text') || '').indexOf(term) !== -1;
      var show = okVerdict && okText;
      tr.style.display = show ? '' : 'none';
      if (show) shown += 1;
    }
    if (visibleCount) visibleCount.textContent = '显示 ' + shown + ' / ' + rows.length + ' 项';
    if (emptyRow) emptyRow.hidden = shown > 0;
  }
  for (var j = 0; j < filterBtns.length; j += 1) {
    (function (btn) {
      btn.addEventListener('click', function () {
        for (var k = 0; k < filterBtns.length; k += 1) {
          var isMe = filterBtns[k] === btn;
          filterBtns[k].classList.toggle('active', isMe);
          filterBtns[k].setAttribute('aria-pressed', isMe ? 'true' : 'false');
        }
        active = btn.getAttribute('data-filter') || 'ALL';
        applyFilter();
      });
    })(filterBtns[j]);
  }
  if (q) q.addEventListener('input', applyFilter);
})();
</script>
</body>
</html>`;
}
