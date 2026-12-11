// The per-screen list of an inventory page: one row per recipe with its grade, note, how it was
// reached and a thumbnail per captured variant. Throws when coverage fails or a capture has no
// grade, so a page with unreached or unrated screens cannot be built.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkCoverage, printCoverage } from './coverage.mjs';
import { RECIPES, SERVERS } from './recipes.mjs';

export const GRADE = { ok: '完成', minor: '完成 · 小问题', raw: '毛坯', dup: '重复' };
const VARIANT_SUFFIX = {
  '1440-light': '',
  '1440-dark': '--1440-dark',
  '390-light': '--390-light',
  '390-dark': '--390-dark',
};
const esc = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// How a recipe reached its screen, in the words a reader checks it by.
export function reachOf(recipe, url) {
  const steps = recipe.steps || recipe.before ? '，再按步骤操作' : '';
  if (recipe.live) {
    const boot = SERVERS[recipe.live]?.boot ?? {};
    const parts = [`真实服务器「${recipe.live}」`];
    if (boot.token) parts.push('需要令牌');
    if (boot.lan) parts.push('局域网地址');
    return `${parts.join('，')}：${url}${steps}`;
  }
  return `fixture：${url}${steps}`;
}

// grades: id -> [grade, note, renamedName?]. `href` prefixes image links (the capture dir as the
// page sees it). `report.unreachable` lists the branches marked unreachable, for the page to show.
export function inventoryRows({ dir, grades, href = 'inventory' }) {
  const report = checkCoverage(dir);
  if (!report.ok) {
    printCoverage(report);
    throw new Error('inventory page refused: coverage failed');
  }
  const results = JSON.parse(readFileSync(join(dir, 'results.json'), 'utf8')).filter(
    (r) => r.error === undefined,
  );
  const recipeOf = Object.fromEntries(RECIPES.map((r) => [r.id, r]));
  const ids = [...new Set(results.map((r) => r.id))].filter((id) => recipeOf[id]);
  const ungraded = ids.filter((id) => grades[id] === undefined);
  if (ungraded.length > 0) throw new Error(`inventory page refused: no grade for ${ungraded.join(', ')}`);
  const order = RECIPES.map((r) => r.id);
  return {
    report,
    rows: ids
      .sort((a, b) => order.indexOf(a) - order.indexOf(b))
      .map((id) => {
        const recipe = recipeOf[id];
        const shots = results.filter((r) => r.id === id);
        const [grade, note, renamed] = grades[id];
        const thumbs = Object.entries(VARIANT_SUFFIX)
          .filter(([key]) => shots.some((r) => (r.variant ?? '1440-light') === key))
          .map(([key, suffix]) => ({ key, file: `${id}${suffix}` }));
        return {
          id,
          group: recipe.group,
          name: renamed ?? recipe.name,
          grade,
          note,
          reach: reachOf(recipe, shots[0].url),
          thumbs,
          html: (cls = 'small') =>
            thumbs
              .map(
                (t) =>
                  `<a href="${href}/${t.file}.png" target="_blank" title="${t.key}"><img class="${cls}" loading="lazy" src="${href}/thumbs/${t.file}.png" alt="${esc(recipe.name)} · ${t.key}"></a>`,
              )
              .join(''),
        };
      }),
  };
}

export function inventoryTable(rows) {
  const groups = [...new Set(rows.map((r) => r.group))];
  return groups
    .map((g) => {
      const list = rows.filter((r) => r.group === g);
      return `<h3>${esc(g)}（${list.filter((r) => r.grade !== 'dup').length}）</h3>
  <table class="inv"><thead><tr><th>界面</th><th>评级</th><th>具体问题</th><th>截图（1440 浅 / 深 · 390 浅 / 深）</th></tr></thead><tbody>
  ${list
    .map(
      (r) =>
        `<tr class="g-${r.grade}"><td><b>${esc(r.name)}</b><div class="url">${esc(r.reach)}</div></td><td><span class="badge b-${r.grade}">${GRADE[r.grade]}</span></td><td>${esc(r.note)}</td><td class="thumbs">${r.html()}</td></tr>`,
    )
    .join('')}
  </tbody></table>`;
    })
    .join('');
}
