import { windowsFeedbackUrl } from '../lib/desktop-releases.mjs';
import { productWindow } from './window.js';
import {
	buildPackagesMarkup,
	createDownloadController,
	formatTerminalCommands,
	INSTALL_INSTRUCTIONS,
	renderStatusHtml,
} from './downloads.js';

const root = document.documentElement;
const $ = (s) => document.querySelector(s);
const each = (s, fn) => document.querySelectorAll(s).forEach(fn);
const en = () => root.lang === 'en';
const install = $('#install');
install.addEventListener('click', (e) => {
	if (e.target !== install) return;
	const r = install.getBoundingClientRect();
	if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) install.close();
});
each('[data-close]', (el) => (el.onclick = () => el.closest('dialog').close()));
const L = (a, b) => (en() ? a : b);
const say = (pair) => L(...pair);
function readInitialReleases() {
	try {
		const el = $('#release-data');
		if (el && el.textContent) return JSON.parse(el.textContent);
	} catch {}
	return {};
}
const ios =
	/iPhone|iPad|iPod/.test(navigator.userAgent) ||
	(navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const platform = /^Win/.test(navigator.platform)
	? 'win'
	: !ios && /^Mac/.test(navigator.platform)
		? 'mac'
		: '';
if (platform !== 'mac') $('#hint').remove();
let detectedArch = '';

const packagesRoot = $('#packages');
const channelTabs = [...document.querySelectorAll('#channel-tabs [role="tab"]')];
const downloadCtrl = createDownloadController({
	platform,
	initialReleases: readInitialReleases(),
	onChange: () => {
		renderVersions();
	},
});
async function detect() {
	if (!platform || detectedArch) return;
	let arch = '';
	try {
		const hint = await navigator.userAgentData?.getHighEntropyValues(['architecture', 'bitness']);
		if (hint?.bitness === '64')
			arch = hint.architecture === 'arm' ? 'arm64' : hint.architecture === 'x86' ? 'x64' : '';
	} catch {}
	if (!arch && platform === 'mac' && /Mac.*ARM64/i.test(navigator.userAgent)) arch = 'arm64';
	if (!arch && platform === 'win' && /Win64; x64/i.test(navigator.userAgent)) arch = 'x64';
	detectedArch = arch;
	if (platform === 'mac' && arch) each('#hint .chip-help', (el) => el.remove());

	renderVersions();
}
function displayThanks() {
	if (!install.open) install.showModal();
	install.scrollTop = 0;
	install.querySelector('[data-close]').focus({ preventScroll: true });
}
function renderVersions() {
	const state = downloadCtrl.getState();
	const ch = state.channel;
	for (const tab of channelTabs) {
		const active = tab.dataset.channel === ch;
		tab.setAttribute('aria-selected', String(active));
		tab.tabIndex = active ? 0 : -1;
	}
	$('#channel-desc').textContent = L(state.meta.descEn, state.meta.descZh);
	const statusEl = $('#channel-status');
	const statusHtml = renderStatusHtml({ ...state, platform, L });
	statusEl.hidden = !statusHtml;
	statusEl.innerHTML = statusHtml;
	const retryBtn = $('#channel-retry');
	if (retryBtn) retryBtn.onclick = () => downloadCtrl.retry();
	packagesRoot.classList.toggle('windows-first', platform === 'win');
	packagesRoot.innerHTML =
		!state.release.available && (state.status === 'loading' || state.status === 'error')
			? ''
			: buildPackagesMarkup({
					release: state.release,
					channel: ch,
					meta: state.meta,
					platform,
					detectedArch,
					L,
				});
	const notes = packagesRoot.querySelector('.build-notes');
	if (notes) $('#channel-desc').append(' ', notes);
	const guide = $('.install-options .sheet-foot a');
	guide.hash = platform === 'win' ? 'windows' : platform;
	packagesRoot.querySelectorAll('a[data-system][download]').forEach((el) => {
		el.onclick = () =>
			thank({
				system: el.dataset.system,
				channel: el.dataset.channel || ch,
				file: el.dataset.file || '',
				version: state.release.packages.find((pkg) => pkg.system === el.dataset.system)?.version,
				url: el.href,
				download: el.download || '',
			});
	});
	packagesRoot.querySelectorAll('[data-switch-channel]').forEach((btn) => {
		btn.onclick = () => downloadCtrl.selectChannel(btn.dataset.switchChannel);
	});
	const macCmdEl = $('#term-cmd-mac');
	if (macCmdEl) macCmdEl.textContent = state.commands.mac;
}
function thank(item) {
	const ch = item.channel === 'canary' ? 'canary' : 'stable';
	const label = ch === 'canary' ? 'Canary' : 'Stable';
	$('#requested').textContent = L(
		'Check your browser’s downloads for the installer.',
		'在浏览器的下载列表中找到安装包。',
	);
	const pill = $('#thanks-channel');
	if (pill) pill.textContent = label;
	$('#filename').textContent = item.file || '';
	const retry = $('#retry');
	retry.href = item.url;
	retry.download = item.download || item.file || '';
	retry.dataset.channel = ch;
	const os = item.system === 'win-x64' ? 'win' : 'mac';
	const help = $('#install .help');
	help.hash = os === 'win' ? 'windows' : 'mac';
	$('#gatekeeper-tip').hidden = os !== 'mac';
	const feedback = $('#install-feedback');
	feedback.hidden = os !== 'win';
	if (os === 'win') feedback.href = windowsFeedbackUrl(ch, item.version);
	$('#steps').innerHTML = INSTALL_INSTRUCTIONS[os].map((s) => '<li>' + say(s) + '</li>').join('');
	const macCmd = formatTerminalCommands(ch).mac;
	each('.gatekeeper-cmd', (el) => {
		el.textContent = macCmd;
	});
	displayThanks();
}
each('.term-copy', (btn) => {
	btn.onclick = async function () {
		const target = $('#' + this.dataset.copyTarget);
		if (!target) return;
		const old = this.innerHTML;
		try {
			await navigator.clipboard.writeText(target.textContent);
			this.textContent = L('Copied', '已复制');
		} catch {
			const range = document.createRange();
			range.selectNodeContents(target);
			getSelection().removeAllRanges();
			getSelection().addRange(range);
			this.textContent = L('Selected', '已选中');
		}
		this.disabled = true;
		setTimeout(() => {
			this.disabled = false;
			this.innerHTML = old;
		}, 1500);
	};
});
channelTabs.forEach((tab, idx) => {
	tab.onclick = () => downloadCtrl.selectChannel(tab.dataset.channel);
	tab.onkeydown = (e) => {
		let next = -1;
		if (e.key === 'ArrowRight') next = (idx + 1) % channelTabs.length;
		else if (e.key === 'ArrowLeft') next = (idx - 1 + channelTabs.length) % channelTabs.length;
		else if (e.key === 'Home') next = 0;
		else if (e.key === 'End') next = channelTabs.length - 1;
		if (next < 0) return;
		e.preventDefault();
		channelTabs[next].focus();
		downloadCtrl.selectChannel(channelTabs[next].dataset.channel);
	};
});
const app = $('.product-window');
app.inert = true;
const expand = $('#enlarge');
const preview = app.closest('figure');
if (document.fullscreenEnabled && preview.requestFullscreen) {
	const enter = expand.getAttribute('aria-label');
	expand.hidden = false;
	expand.title = enter;
	document.addEventListener('fullscreenchange', () => {
		const active = document.fullscreenElement === preview;
		expand.title = active ? expand.dataset.exit : enter;
		expand.setAttribute('aria-label', expand.title);
	});
	expand.onclick = async () => {
		try {
			if (document.fullscreenElement === preview) await document.exitFullscreen();
			else await preview.requestFullscreen();
		} catch {
			if (!document.fullscreenElement) expand.hidden = true;
		}
	};
}
const demo = productWindow(app, { saveData: navigator.connection?.saveData });
renderVersions();
detect();
if (platform === 'win') {
	downloadCtrl.selectChannel('canary');
} else {
	const releaseCheck = new IntersectionObserver((entries) => {
		if (entries.some((entry) => entry.isIntersecting)) {
			releaseCheck.disconnect();
			const state = downloadCtrl.getState();
			if (state.status !== 'loading' && state.channel === 'stable') downloadCtrl.selectChannel('stable');
		}
	});
	releaseCheck.observe($('#versions'));
}
document.addEventListener('visibilitychange', () => {
	const state = downloadCtrl.getState();
	if (!document.hidden && state.channel === 'canary' && state.status !== 'loading' && !install.open) {
		downloadCtrl.retry();
	}
});

$('.other').onclick = () => {
	install.close();
	$('#channel-tabs [aria-selected="true"]').focus();
};
const motion = $('.motion');
motion.onclick = () => $('#motion').click();
let visible = false;
function updatePlayback() {
	const still = root.classList.contains('still');
	motion.querySelector('span').textContent = still ? L('Play', '播放') : L('Pause', '暂停');
	motion.querySelector('use').setAttribute('href', still ? '#ui-play' : '#ui-pause');
	demo.play(visible && !document.hidden && !still);
}
new IntersectionObserver(([entry]) => {
	visible = entry.isIntersecting;
	updatePlayback();
}).observe(app);
document.addEventListener('visibilitychange', updatePlayback);
window.addEventListener('motionchange', updatePlayback);
function reading() {
	document.body.classList.toggle('reading', scrollY > 48);
}
addEventListener('scroll', reading, { passive: true });
reading();
if (location.hash === '#guides') $('#guides').open = true;
const el = (id) => document.getElementById(id);
const states = [
	[
		L('You', '你'),
		L(
			'“Find out why mobile sign-ups dropped. Fix it, run the tests, and wait for my review.”',
			'“查查手机注册量为什么掉了。修好后跑一遍测试，等我看过再发。”',
		),
		L('Assign tasks →', '分派任务 →'),
	],
	[
		L('Cairn', 'Cairn'),
		L(
			'The keyboard covers the sign-up button. Cairn gives each agent a separate Git worktree.',
			'软键盘挡住了注册按钮。Cairn 为两个助手各开一个独立工作区。',
		),
		L('Check results →', '查看结果 →'),
	],
	[
		L('Cairn', 'Cairn'),
		L(
			'The button stays visible when the keyboard opens. The regression test passes. Release the fix?',
			'现在弹出键盘时也能看到按钮。回归测试通过，现在发布吗？',
		),
		L('Approve release', '同意发布'),
	],
	[
		L('Approved.', '已同意。'),
		L(
			'You approved the fix. This demo leaves your code and deployments untouched.',
			'你同意了这次发布。演示不会修改代码或触发部署。',
		),
		L('Replay ↺', '重新体验 ↺'),
	],
	[
		L('On hold.', '已暂缓。'),
		L(
			'The fix stays in its workspace. Nothing ships until you say so.',
			'改动留在工作区里，等你同意后再发布。',
		),
		L('Replay ↺', '重新体验 ↺'),
	],
];
let step = 0;
function walkthrough(n) {
	step = n;
	const [title, text, button] = states[n];
	el('progress').textContent = L('Demo   ', '模拟   ') + ('0' + Math.min(n + 1, 3)) + ' / 03';
	el('step').textContent = title;
	el('explain').textContent = text;
	el('advance').textContent = button;
	el('wait').hidden = n !== 2;
	el('tasks').replaceChildren();
	if (n === 1)
		for (const [name, action] of [
			['Claude Code', L('Fix the mobile layout', '调整移动端布局')],
			['Codex', L('Add a regression test', '补充回归测试')],
		]) {
			const row = document.createElement('div'),
				b = document.createElement('b');
			b.textContent = name;
			row.append(b, action);
			el('tasks').append(row);
		}
}
el('advance').onclick = () => walkthrough(step > 2 ? 0 : step + 1);
el('wait').onclick = () => {
	walkthrough(4);
	el('advance').focus({ preventScroll: true });
};
walkthrough(0);
el('advance').disabled = false;
