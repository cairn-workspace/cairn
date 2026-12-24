import type { EvalCaseOutcome, EvalRunReport, SplitSummary } from './index.js';

export interface EvalComparisonSummary {
  suite: string;
  baselineSha: string;
  currentSha: string;
  baselinePassRate: number;
  currentPassRate: number;
  passRateDelta: number;
  regressionsCount: number;
  improvementsCount: number;
  infraErrorsCount: number;
  hasRegression: boolean;
  regressions: Array<{ id: string; from: string; to: string; reasons: string[] }>;
  improvements: Array<{ id: string; from: string; to: string }>;
}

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

function barColor(rate: number): string {
  if (rate >= 0.85) return '#16a34a';
  if (rate >= 0.5) return '#d97706';
  return '#dc2626';
}

function calibrationTag(rate: number): { label: string; cls: string } {
  if (rate >= 0.9) return { label: '饱和 → 迁入回归并升难度', cls: 'tag-sat' };
  if (rate >= 0.4) return { label: '能力区分区 → 推进 RSI 修复', cls: 'tag-mid' };
  return { label: '低分区 → 核查根因并补阶梯题', cls: 'tag-low' };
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

function renderSplitRow(name: string, mode: string, s: SplitSummary): string {
  const w = Math.max(2, Math.round(s.passRate * 100));
  return `<tr>
    <td><strong>${escapeHtml(name)}</strong></td>
    <td>${escapeHtml(mode)}</td>
    <td>${s.total}</td>
    <td class="c-pass">${s.pass}</td>
    <td class="c-fail">${s.fail}</td>
    <td class="c-infra">${s.infraError}</td>
    <td><div class="bar-wrap"><div class="bar" style="width:${w}%;background:${barColor(s.passRate)}"></div><span>${pct(s.passRate)}</span></div></td>
  </tr>`;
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
  const models =
    [...new Set(runs.map((r) => r.model).filter(Boolean))].join(', ') || 'deterministic';
  const generatedAt = new Date().toISOString();

  const suiteRows = runs
    .flatMap((r) => {
      const rows = [renderSplitRow(r.suite, r.mode, r.counts)];
      if (r.splits) {
        for (const [sp, spSum] of Object.entries(r.splits)) {
          rows.push(renderSplitRow(`↳ ${r.suite} [${sp}]`, 'split', spSum));
        }
      }
      return rows;
    })
    .join('\n');

  const catMap = new Map<string, { pass: number; fail: number; infra: number; total: number }>();
  for (const r of runs) {
    for (const c of r.cases) {
      const key = `${r.suite} / ${c.category || 'general'}`;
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
      const w = Math.max(2, Math.round(rate * 100));
      return `<tr>
        <td>${escapeHtml(key)}</td>
        <td>${v.pass} / ${v.total}${v.infra > 0 ? ` (${v.infra} infra)` : ''}</td>
        <td><div class="bar-wrap"><div class="bar" style="width:${w}%;background:${barColor(rate)}"></div><span>${pct(rate)}</span></div></td>
        <td><span class="tag ${tag.cls}">${escapeHtml(tag.label)}</span></td>
      </tr>`;
    })
    .join('\n');

  const cmpSection =
    opts.comparisons && opts.comparisons.length > 0
      ? `<section class="card">
        <h2>基线对照（Baseline vs Current）</h2>
        <table>
          <thead><tr><th>Suite</th><th>Base SHA</th><th>Curr SHA</th><th>Base Pass</th><th>Curr Pass</th><th>Delta</th><th>改进</th><th>退化</th></tr></thead>
          <tbody>${opts.comparisons
            .map((cmp) => {
              const delta = `${cmp.passRateDelta >= 0 ? '+' : ''}${(cmp.passRateDelta * 100).toFixed(1)}%`;
              return `<tr>
                <td>${escapeHtml(cmp.suite)}</td>
                <td><code>${escapeHtml(cmp.baselineSha.slice(0, 9))}</code></td>
                <td><code>${escapeHtml(cmp.currentSha.slice(0, 9))}</code></td>
                <td>${pct(cmp.baselinePassRate)}</td>
                <td>${pct(cmp.currentPassRate)}</td>
                <td class="${cmp.passRateDelta >= 0 ? 'c-pass' : 'c-fail'}">${delta}</td>
                <td>${cmp.improvementsCount}</td>
                <td class="${cmp.regressionsCount > 0 ? 'c-fail' : ''}">${cmp.regressionsCount}</td>
              </tr>`;
            })
            .join('\n')}</tbody>
        </table>
      </section>`
      : '';

  const allCases: Array<{ suite: string; c: EvalCaseOutcome }> = runs.flatMap((r) =>
    r.cases.map((c) => ({ suite: r.suite, c })),
  );
  const caseRows = allCases
    .map(({ suite, c }) => {
      const reasons = c.reasons.length > 0 ? c.reasons.join(' | ') : '—';
      const tokens = c.tokens !== undefined ? String(c.tokens) : '—';
      const wall = c.wallMs !== undefined ? `${c.wallMs}ms` : '—';
      return `<tr data-verdict="${escapeHtml(c.verdict)}" data-text="${escapeHtml(`${suite} ${c.id} ${c.split ?? ''} ${c.category ?? ''} ${reasons}`.toLowerCase())}">
        <td>${escapeHtml(suite)}</td>
        <td><code>${escapeHtml(c.id)}</code></td>
        <td>${escapeHtml(c.split ?? '—')}</td>
        <td>${escapeHtml(c.category ?? '—')}</td>
        <td><span class="badge b-${escapeHtml(c.verdict)}">${escapeHtml(c.verdict)}</span></td>
        <td class="reasons">${escapeHtml(reasons)}</td>
        <td>${escapeHtml(tokens)}</td>
        <td>${escapeHtml(wall)}</td>
      </tr>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  :root { --bg:#0f172a; --card:#1e293b; --muted:#94a3b8; --text:#f1f5f9; --border:#334155; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--text); padding:24px; line-height:1.45; }
  .wrap { max-width:1280px; margin:0 auto; display:grid; gap:18px; }
  .header { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:flex-end; gap:12px; border-bottom:1px solid var(--border); padding-bottom:14px; }
  h1 { margin:0; font-size:22px; }
  h2 { margin:0 0 12px; font-size:16px; color:#e2e8f0; }
  .meta { color:var(--muted); font-size:13px; }
  .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:12px; }
  .kpi { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:14px; }
  .kpi .lbl { font-size:12px; color:var(--muted); }
  .kpi .val { font-size:26px; font-weight:700; margin-top:4px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:16px; overflow-x:auto; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th,td { text-align:left; padding:8px 10px; border-bottom:1px solid var(--border); vertical-align:top; }
  th { color:var(--muted); font-weight:600; font-size:12px; text-transform:uppercase; }
  .c-pass { color:#4ade80; font-weight:600; }
  .c-fail { color:#f87171; font-weight:600; }
  .c-infra { color:#fbbf24; font-weight:600; }
  .bar-wrap { display:flex; align-items:center; gap:8px; min-width:140px; }
  .bar { height:8px; border-radius:99px; }
  .badge,.tag { display:inline-block; padding:2px 8px; border-radius:99px; font-size:11px; font-weight:600; }
  .b-PASS,.tag-sat { background:rgba(22,163,74,.2); color:#4ade80; }
  .b-FAIL,.tag-low { background:rgba(220,38,38,.2); color:#fca5a5; }
  .b-INFRA_ERROR { background:rgba(217,119,6,.2); color:#fcd34d; }
  .tag-mid { background:rgba(217,119,6,.2); color:#fcd34d; }
  .controls { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:12px; align-items:center; }
  .btn { background:#0f172a; color:var(--text); border:1px solid var(--border); border-radius:8px; padding:6px 12px; cursor:pointer; font-size:13px; }
  .btn.active { background:#2563eb; border-color:#3b82f6; }
  input[type="search"] { background:#0f172a; color:var(--text); border:1px solid var(--border); border-radius:8px; padding:6px 10px; min-width:240px; font-size:13px; }
  .reasons { max-width:420px; word-break:break-word; color:#cbd5e1; }
  code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="header">
    <div>
      <h1>${escapeHtml(title)}</h1>
      <div class="meta">Git SHA: <code>${escapeHtml(shas)}</code> · Model: <code>${escapeHtml(models)}</code> · Generated: ${escapeHtml(generatedAt)}</div>
    </div>
  </div>
  <div class="kpis">
    <div class="kpi"><div class="lbl">总检查项</div><div class="val">${agg.total}</div></div>
    <div class="kpi"><div class="lbl">实测模型通过率 (${agg.liveCompleted} 有效)</div><div class="val c-pass">${pct(agg.livePassRate)}</div></div>
    <div class="kpi"><div class="lbl">PASS</div><div class="val c-pass">${agg.pass}</div></div>
    <div class="kpi"><div class="lbl">FAIL (真能力缺陷)</div><div class="val c-fail">${agg.fail}</div></div>
    <div class="kpi"><div class="lbl">INFRA_ERROR (排除计分)</div><div class="val c-infra">${agg.infraError}</div></div>
  </div>
  <section class="card">
    <h2>各套件总览（含 Dev / Holdout 盲测拆分）</h2>
    <table>
      <thead><tr><th>Suite / Split</th><th>Mode</th><th>Total</th><th>PASS</th><th>FAIL</th><th>INFRA</th><th>Pass Rate</th></tr></thead>
      <tbody>${suiteRows}</tbody>
    </table>
  </section>
  <section class="card">
    <h2>能力维度拆解与难度校准建议</h2>
    <table>
      <thead><tr><th>Suite / Category</th><th>Passed / Total</th><th>Pass Rate</th><th>难度校准建议</th></tr></thead>
      <tbody>${catRows}</tbody>
    </table>
  </section>
  ${cmpSection}
  <section class="card">
    <h2>明细浏览器（${allCases.length} 项）</h2>
    <div class="controls">
      <button class="btn active" data-filter="ALL">全部 (${allCases.length})</button>
      <button class="btn" data-filter="FAIL">仅 FAIL (${agg.fail})</button>
      <button class="btn" data-filter="PASS">仅 PASS (${agg.pass})</button>
      <button class="btn" data-filter="INFRA_ERROR">仅 INFRA (${agg.infraError})</button>
      <input id="q" type="search" placeholder="搜索 case ID / 分类 / 失败原因..." />
    </div>
    <table>
      <thead><tr><th>Suite</th><th>Case ID</th><th>Split</th><th>Category</th><th>Verdict</th><th>Reasons</th><th>Tokens</th><th>Wall</th></tr></thead>
      <tbody id="rows">${caseRows}</tbody>
    </table>
  </section>
</div>
<script>
(() => {
  let active = 'ALL';
  const rows = [...document.querySelectorAll('#rows tr')];
  const q = document.getElementById('q');
  function apply() {
    const term = (q.value || '').trim().toLowerCase();
    for (const tr of rows) {
      const okVerdict = active === 'ALL' || tr.dataset.verdict === active;
      const okText = !term || (tr.dataset.text || '').includes(term);
      tr.style.display = okVerdict && okText ? '' : 'none';
    }
  }
  for (const btn of document.querySelectorAll('.btn[data-filter]')) {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.btn[data-filter]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      active = btn.dataset.filter || 'ALL';
      apply();
    });
  }
  q.addEventListener('input', apply);
})();
</script>
</body>
</html>`;
}
