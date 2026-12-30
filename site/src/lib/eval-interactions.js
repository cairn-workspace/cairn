const root = document.querySelector('[data-library]');
const all = (selector) => [...root.querySelectorAll(selector)];
const exercises = all('.exercise');
exercises.forEach((exercise, i) => {
  const choices = [...exercise.querySelectorAll('[data-choice]')];
  const verdict = exercise.querySelector('[data-verdict]');
  const title = verdict.querySelector('strong');
  const answer = choices.find((b) => b.dataset.correct === 'true');
  for (const button of choices)
    button.onclick = () => {
      for (const b of choices) b.setAttribute('aria-pressed', String(b === button));
      exercise.classList.add('answered');
      title.textContent =
        button === answer
          ? title.dataset.right
          : title.dataset.wrong + ' ' + answer.firstElementChild.textContent;
      verdict.hidden = false;
    };
  exercise.querySelector('[data-next]').onclick = () => {
    exercise.hidden = true;
    const next = exercises[(i + 1) % exercises.length];
    next.hidden = false;
    next.querySelector('h2').focus({ preventScroll: true });
    if (root.querySelector('.try').getBoundingClientRect().top < 66)
      root.querySelector('.try').scrollIntoView();
  };
});
const rows = all('.case');
const tabs = all('[data-suite]');
const select = root.querySelector('#case-suite');
const query = root.querySelector('#case-search');
const more = root.querySelector('[data-more]');
const empty = root.querySelector('[data-empty]');
const page = 12;
let limit = page;
let matches = [];
const terms = rows.map((row) =>
  [row.id, row.dataset.group, row.dataset.label, row.firstElementChild.textContent]
    .join(' ')
    .toLowerCase(),
);
function display() {
  const needle = query.value.trim().toLowerCase();
  const group = select.value;
  for (const tab of tabs) tab.setAttribute('aria-pressed', String(tab.dataset.suite === group));
  matches = rows.filter(
    (row, i) => (!group || row.dataset.group === group) && terms[i].includes(needle),
  );
  const count = matches.length;
  const visible = new Set(matches.slice(0, limit));
  for (const row of rows) {
    row.hidden = !visible.has(row);
    if (row.hidden) row.open = false;
  }
  root.querySelector('#case-count').textContent = String(count);
  empty.hidden = count > 0;
  more.hidden = count <= limit;
}
function filter() {
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  limit = page;
  display();
}
for (const tab of tabs)
  tab.onclick = () => {
    select.value = tab.dataset.suite;
    filter();
    if (root.querySelector('.filters').getBoundingClientRect().top < 70) {
      root.querySelector('.browse').scrollIntoView({ block: 'start' });
    }
  };
select.onchange = filter;
query.oninput = filter;
empty.querySelector('button').onclick = () => {
  query.value = '';
  select.value = '';
  filter();
  query.focus();
};
more.onclick = () => {
  const next = matches[limit];
  limit += page;
  display();
  next?.querySelector('summary').focus({ preventScroll: true });
};
function follow() {
  const index = rows.findIndex((row) => '#' + row.id === location.hash);
  if (index < 0) return;
  select.value = '';
  query.value = '';
  limit = Math.max(page, index + 1);
  display();
  const row = rows[index];
  row.open = true;
  row.firstElementChild.focus({ preventScroll: true });
  row.scrollIntoView({ block: 'start' });
}
display();
follow();
window.addEventListener('hashchange', follow);
for (const row of rows) {
  row.addEventListener('toggle', () => {
    if (row.open) history.replaceState(null, '', '#' + row.id);
    else if (location.hash === '#' + row.id)
      history.replaceState(null, '', location.pathname + location.search);
  });
}
document.querySelector('#lang').addEventListener('click', (e) => {
  e.currentTarget.hash = location.hash;
});
for (const link of all('a[href^="#"]'))
  link.onclick = () => {
    if (location.hash === link.hash) follow();
  };
for (const button of all('[data-copy]'))
  button.onclick = async () => {
    const text = button.previousElementSibling;
    const status = button.parentElement.nextElementSibling;
    const zh = document.documentElement.lang.startsWith('zh');
    try {
      await navigator.clipboard.writeText(text.textContent);
      status.textContent = zh ? '已复制命令' : 'Command copied';
    } catch {
      window.getSelection().selectAllChildren(text);
      status.textContent = zh
        ? '已选中命令，请手动复制。'
        : 'Command selected. Copy the selection.';
    }
  };
