import { sea } from './sea.js';
const root = document.documentElement;
const el = (id) => document.getElementById(id),
	cn = document.documentElement.lang === 'zh-CN';
const menu = el('links'),
	trigger = el('trigger'),
	theme = el('theme'),
	motion = el('motion');
const reduce = matchMedia('(prefers-reduced-motion: reduce)');
let paused = reduce.matches || new URLSearchParams(location.search).has('still');
function openMenu(on) {
	menu.hidden = !on;
	trigger.setAttribute('aria-expanded', on);
	document.body.classList.toggle('open', on);
	document.querySelector('main').inert = on;
	document.querySelector('footer').inert = on;
}
menu.addEventListener('click', (e) => {
	if (e.target.closest('a')) openMenu(false);
});
window.addEventListener('pageshow', () => openMenu(false));
addEventListener('hashchange', updatePaths);
trigger.onclick = () => openMenu(menu.hidden);
document.addEventListener('keydown', (e) => {
	if (e.key === 'Escape' && !menu.hidden) {
		openMenu(false);
		trigger.focus();
	}
});
document.addEventListener('click', (e) => {
	if (!menu.hidden && !e.target.closest('header')) openMenu(false);
});
document.addEventListener('focusin', (e) => {
	if (!menu.hidden && !e.target.closest('.controls')) openMenu(false);
});
function labels() {
	root.classList.toggle('still', paused);
	updatePaths();
	const day = document.documentElement.classList.contains('day');
	theme.setAttribute(
		'aria-label',
		cn ? (day ? '切到夜晚' : '切到白天') : day ? 'Switch to night' : 'Switch to daylight',
	);
	motion.textContent = cn ? (paused ? '播放动效' : '暂停动效') : paused ? 'Play motion' : 'Pause motion';
}
theme.onclick = () => {
	document.documentElement.classList.toggle('day');
	const next = root.classList.contains('day') ? 'light' : 'dark';
	root.dataset.theme = next;
	try {
		localStorage.setItem('starlight-theme', next);
	} catch {}
	const url = new URL(location.href);
	url.searchParams.set('theme', next);
	history.replaceState(history.state, '', url);
	labels();
	window.dispatchEvent(new Event('lightchange'));
};
function pause(v) {
	paused = v;
	labels();
	window.dispatchEvent(new Event('motionchange'));
}
motion.onclick = () => pause(!paused);
reduce.addEventListener('change', () => pause(reduce.matches));
labels();

function updatePaths() {
	const language = el('language');
	for (const a of document.querySelectorAll('a[data-local], #language')) {
		if (a.getAttribute('href').startsWith('#')) continue;
		const url = new URL(a.href);
		url.searchParams.set('theme', root.dataset.theme);
		if (paused) url.searchParams.set('still', '1');
		else url.searchParams.delete('still');
		if (a === language) {
			url.searchParams.set('lang', cn ? 'en' : 'zh');
			url.hash = location.hash;
		}
		a.href = url.href;
	}
}
el('search').onclick = (event) => {
	event.stopPropagation();
	openMenu(false);
	trigger.focus();
	document.querySelector('site-search button[data-open-modal]').click();
};
sea(root, motion);
