import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CdpSession, discoverPageTarget } from './windows-cdp-verify.mjs';

const HELPER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'windows-desktop.ps1');
const LONG_PROJECT_NAME =
  'Windows 原生窗口外框与磁盘位置的长标题检查：侧边栏、标题栏和窗口按钮不能互相挤压 long title';

const HIT = {
  caption: 2,
  minimize: 8,
  maximize: 9,
  left: 10,
  right: 11,
  top: 12,
  topLeft: 13,
  topRight: 14,
  bottom: 15,
  bottomLeft: 16,
  bottomRight: 17,
  close: 20,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function nativeCaptionButtons(info) {
  const scale = info.dpi / 96;
  const border = 7 * scale;
  const width = 46 * scale;
  const y = Math.round(info.rect.top + 15 * scale);
  const closeX = info.rect.right - border - width / 2;
  return [
    { name: 'minimize', x: Math.round(closeX - 2 * width), y },
    { name: 'maximize', x: Math.round(closeX - width), y },
    { name: 'close', x: Math.round(closeX), y },
  ];
}

export function toScreen(info, rect, dpr) {
  return {
    x: Math.round(info.client.x + (rect.x + rect.width / 2) * dpr),
    y: Math.round(info.client.y + (rect.y + rect.height / 2) * dpr),
  };
}

export function movedBy(before, after) {
  return { dx: after.rect.left - before.rect.left, dy: after.rect.top - before.rect.top };
}

class Tour {
  constructor({ cdp, pid, outDir }) {
    this.cdp = cdp;
    this.pid = pid;
    this.outDir = outDir;
    this.shots = [];
    this.checks = [];
    this.notes = [];
  }

  desk(action, params = {}) {
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', HELPER, '-Action', action];
    if (action !== 'move' && action !== 'click' && action !== 'dblclick' && action !== 'drag') {
      args.push('-ProcessId', String(this.pid));
    }
    for (const [key, value] of Object.entries(params)) args.push(`-${key}`, String(value));
    const run = spawnSync('powershell.exe', args, { encoding: 'utf8', timeout: 60_000 });
    const line =
      (run.stdout ?? '')
        .split(/\r?\n/)
        .map((each) => each.slice(Math.max(0, each.indexOf('{'))))
        .filter((each) => each.startsWith('{'))
        .at(-1) ?? '';
    if (run.status !== 0 || line === '') {
      throw new Error(`windows-desktop ${action} failed: ${run.stderr || run.stdout || run.error}`);
    }
    return JSON.parse(line);
  }

  async evaluate(expression) {
    const res = await this.cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(
        `evaluate failed: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`,
      );
    }
    return res?.result?.value;
  }

  async waitFor(expression, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.evaluate(`Boolean(${expression})`)) return true;
      await sleep(300);
    }
    return false;
  }

  check(name, ok, detail, { gate = false } = {}) {
    this.checks.push({ name, ok: Boolean(ok), gate, detail });
  }

  async shot(name) {
    await sleep(500);
    const file = path.join(this.outDir, name);
    this.desk('shot', { Out: file });
    const window = this.desk('info');
    const controls = await this.controls();
    this.shots.push({ name, window, controls });
    return window;
  }

  async controls() {
    const info = this.desk('info');
    const found = await this.evaluate(`(() => {
      const dpr = window.devicePixelRatio || 1;
      return {
        dpr,
        items: [...document.querySelectorAll('[data-window-control]')].map((el) => {
          const r = el.getBoundingClientRect();
          return { name: el.dataset.windowControl, x: r.x, y: r.y, width: r.width, height: r.height };
        }),
      };
    })()`);
    if (found.items.length > 0) {
      return {
        drawn: true,
        items: found.items.map((item) => ({ name: item.name, ...toScreen(info, item, found.dpr) })),
      };
    }
    return { drawn: false, items: nativeCaptionButtons(info) };
  }

  async control(name) {
    const { items } = await this.controls();
    const want = name === 'maximize' ? ['maximize', 'restore'] : [name];
    return items.find((item) => want.includes(item.name)) ?? null;
  }

  async dragPoint() {
    const info = this.desk('info');
    const spot = await this.evaluate(`(() => {
      const spacer = document.querySelector('[data-testid="team-row"] > span[aria-hidden="true"]');
      if (!spacer || getComputedStyle(spacer).display === 'none') return null;
      const r = spacer.getBoundingClientRect();
      if (r.width < 4) return null;
      return { x: r.x, y: r.y, width: r.width, height: r.height, dpr: window.devicePixelRatio || 1 };
    })()`);
    const drawn = (await this.controls()).drawn;
    if (drawn && spot) return toScreen(info, spot, spot.dpr);
    const scale = info.dpi / 96;
    return {
      x: Math.round((info.rect.left + info.rect.right) / 2),
      y: Math.round(info.rect.top + 15 * scale),
    };
  }

  async restoreIfZoomed() {
    if (this.desk('info').zoomed) {
      this.desk('focus');
      this.desk('keys', { Keys: 'win+down' });
      await sleep(600);
    }
  }

  async setTheme(theme) {
    await this.evaluate(`(() => {
      const old = localStorage.getItem('cairn-theme');
      localStorage.setItem('cairn-theme', ${JSON.stringify(theme)});
      window.dispatchEvent(new StorageEvent('storage', { key: 'cairn-theme', oldValue: old, newValue: ${JSON.stringify(theme)} }));
      return true;
    })()`);
    await sleep(800);
  }

  async toggleSidebar() {
    await this.evaluate(
      `document.querySelector('[data-testid="sidebar-toggle"]')?.click() ?? null`,
    );
    await sleep(800);
  }

  async hoverEach(prefix) {
    const { items, drawn } = await this.controls();
    for (const item of items) {
      this.desk('move', { X: item.x, Y: item.y });
      await sleep(item.name === 'maximize' || item.name === 'restore' ? 2200 : 700);
      const hit = this.desk('hittest', { X: item.x, Y: item.y });
      this.notes.push({ hover: item.name, drawn, hit });
      await this.shot(`${prefix}-${item.name}.png`);
    }
    const info = this.desk('info');
    this.desk('move', {
      X: Math.round((info.rect.left + info.rect.right) / 2),
      Y: Math.round((info.rect.top + info.rect.bottom) / 2),
    });
    await sleep(600);
  }
}

export async function runTour({ cdpPort, expectOrigin, pid, outDir, timeoutMs = 45_000 }) {
  fs.mkdirSync(outDir, { recursive: true });
  const target = await discoverPageTarget(cdpPort, expectOrigin, timeoutMs);
  const cdp = new CdpSession(target.webSocketDebuggerUrl);
  await cdp.connect(timeoutMs);
  const tour = new Tour({ cdp, pid, outDir });
  try {
    await cdp.send('Runtime.enable');
    tour.notes.push({ resolution: tour.desk('resolution', { W: 1920, H: 1080 }) });

    const skipped = await tour.evaluate(`(() => {
      const button = [...document.querySelectorAll('button')].find((el) => /^(暂时跳过|Skip for now)$/.test(el.textContent.trim()));
      button?.click();
      return Boolean(button);
    })()`);
    tour.notes.push({ firstRunSkipped: skipped });
    tour.check(
      'main shell shown',
      await tour.waitFor(`document.querySelector('[data-testid="team-row"]')`, timeoutMs),
    );

    const first = tour.desk('info');
    tour.notes.push({
      shell: await tour.evaluate(`document.documentElement.dataset.shell ?? null`),
    });
    const width = Math.min(1440, first.screen.width - 80);
    const height = Math.min(900, first.screen.height - 120);
    tour.desk('place', { X: 40, Y: 30, W: width, H: height });
    const placed = await tour.shot('10-open-light.png');
    const gate = { gate: true };
    tour.check('no menu bar', !placed.hasMenu, { hasMenu: placed.hasMenu }, gate);
    tour.check(
      'no native caption',
      !placed.hasCaption,
      { captionHeight: placed.captionHeight },
      gate,
    );
    tour.check('resizable frame', placed.hasSizeFrame, { hasSizeFrame: placed.hasSizeFrame }, gate);

    await tour.hoverEach('11-hover');
    const max = await tour.control('maximize');
    if (max) {
      const hit = tour.desk('hittest', { X: max.x, Y: max.y });
      tour.check(
        'maximize answers HTMAXBUTTON (snap layouts)',
        hit.code === HIT.maximize || hit.rootCode === HIT.maximize,
        hit,
        gate,
      );
      tour.desk('click', { X: max.x, Y: max.y });
      await sleep(900);
      const zoomed = await tour.shot('13-maximized-light.png');
      tour.check('maximize button maximizes', zoomed.zoomed, { zoomed: zoomed.zoomed });
      await tour.hoverEach('13-hover-maximized');
      const restore = await tour.control('maximize');
      if (restore) {
        tour.desk('click', { X: restore.x, Y: restore.y });
        await sleep(900);
        tour.check('restore button restores', !tour.desk('info').zoomed);
      }
    }
    await tour.restoreIfZoomed();

    const spot = await tour.dragPoint();
    tour.notes.push({ dragPoint: spot, hit: tour.desk('hittest', { X: spot.x, Y: spot.y }) });
    tour.desk('dblclick', { X: spot.x, Y: spot.y });
    await sleep(900);
    const dbl = await tour.shot('14-dblclick-maximized.png');
    tour.check('double-click top bar maximizes', dbl.zoomed, { zoomed: dbl.zoomed });
    const spotMax = await tour.dragPoint();
    tour.desk('dblclick', { X: spotMax.x, Y: spotMax.y });
    await sleep(900);
    tour.check('double-click again restores', !tour.desk('info').zoomed);
    await tour.restoreIfZoomed();

    const beforeDrag = tour.desk('info');
    const grab = await tour.dragPoint();
    tour.desk('drag', { X: grab.x, Y: grab.y, DX: 120, DY: 60 });
    const afterDrag = tour.desk('info');
    const moved = movedBy(beforeDrag, afterDrag);
    tour.check(
      'drag on empty top bar moves window',
      Math.abs(moved.dx - 120) <= 8 && Math.abs(moved.dy - 60) <= 8,
      moved,
    );

    const r = afterDrag.rect;
    const midX = Math.round((r.left + r.right) / 2);
    const midY = Math.round((r.top + r.bottom) / 2);
    const probes = {
      left: [r.left + 2, midY],
      right: [r.right - 3, midY],
      top: [midX, r.top + 1],
      bottom: [midX, r.bottom - 3],
      topLeft: [r.left + 2, r.top + 1],
      topRight: [r.right - 3, r.top + 1],
      bottomLeft: [r.left + 2, r.bottom - 3],
      bottomRight: [r.right - 3, r.bottom - 3],
    };
    const edgeHits = {};
    for (const [edge, [x, y]] of Object.entries(probes)) {
      const hit = tour.desk('hittest', { X: x, Y: y });
      edgeHits[edge] = hit;
      tour.check(`resize edge ${edge}`, hit.code === HIT[edge] || hit.rootCode === HIT[edge], hit);
    }
    const beforeResize = tour.desk('info');
    tour.desk('drag', { X: probes.right[0], Y: probes.right[1], DX: -120, DY: 0 });
    const afterResize = tour.desk('info');
    const narrowed =
      beforeResize.rect.right -
      beforeResize.rect.left -
      (afterResize.rect.right - afterResize.rect.left);
    tour.check('drag right edge resizes', Math.abs(narrowed - 120) <= 12, { narrowed });

    tour.desk('focus');
    tour.desk('keys', { Keys: 'win+up' });
    tour.check('Win+Up maximizes', tour.desk('info').zoomed);
    tour.desk('keys', { Keys: 'win+down' });
    tour.check('Win+Down restores', !tour.desk('info').zoomed);
    tour.desk('place', { X: 40, Y: 30, W: width, H: height });

    await tour.toggleSidebar();
    await tour.shot('20-folded-light.png');
    await tour.toggleSidebar();

    await tour.setTheme('dark');
    await tour.shot('21-open-dark.png');
    const closeDark = await tour.control('close');
    if (closeDark) {
      tour.desk('move', { X: closeDark.x, Y: closeDark.y });
      await sleep(700);
      await tour.shot('22-hover-close-dark.png');
      tour.desk('move', { X: midX, Y: midY });
    }
    await tour.toggleSidebar();
    await tour.shot('23-folded-dark.png');
    await tour.toggleSidebar();
    tour.desk('focus');
    tour.desk('keys', { Keys: 'win+up' });
    await tour.shot('24-maximized-dark.png');
    tour.desk('keys', { Keys: 'win+down' });
    tour.desk('place', { X: 40, Y: 30, W: width, H: height });
    await tour.setTheme('light');

    const project = await tour.evaluate(`fetch('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: ${JSON.stringify(LONG_PROJECT_NAME)} }),
    }).then(async (res) => ({ status: res.status, body: await res.json().catch(() => null) }))`);
    tour.notes.push({
      longProject: { status: project?.status, id: project?.body?.id ?? project?.body?.project?.id },
    });
    const projectId = project?.body?.id ?? project?.body?.project?.id;
    if (projectId) {
      await tour.evaluate(
        `(location.assign('/app?project=' + ${JSON.stringify(projectId)}), true)`,
      );
      await tour.waitFor(`document.querySelector('[data-testid="channel-identity"]')`, timeoutMs);
      await tour.shot('25-long-title-light.png');
      await tour.toggleSidebar();
      await tour.shot('26-long-title-folded.png');
      await tour.toggleSidebar();
    }

    await tour.evaluate(`(location.assign('/app/resources/machines'), true)`);
    const listed = await tour.waitFor(
      `document.querySelector('[data-testid="machine-item-open"]')`,
      timeoutMs,
    );
    tour.notes.push({ machinesListed: listed });
    await tour.shot('30-machines-list.png');
    await tour.evaluate(`(() => {
      const row = document.querySelector('[data-testid="machine-item-open"]');
      row?.click();
      return Boolean(row);
    })()`);
    const detail = await tour.waitFor(
      `document.querySelector('[data-testid="machine-specs"]')`,
      timeoutMs,
    );
    const specs = detail
      ? await tour.evaluate(`(() => {
          const rows = ['machine-specs', 'machine-data-disk', 'machine-data-location'].map((id) => [
            id,
            document.querySelector('[data-testid="' + id + '"]')?.innerText ?? null,
          ]);
          document
            .querySelector('[data-testid="machine-data-disk"], [data-testid="machine-specs"]')
            ?.scrollIntoView({ block: 'center' });
          return Object.fromEntries(rows);
        })()`)
      : null;
    tour.notes.push({ machineSpecs: specs });
    await sleep(300);
    await tour.shot('31-machine-detail.png');

    tour.desk('focus');
    tour.desk('keys', { Keys: 'alt+f4' });
    await sleep(800);
    const closed = tour.desk('info');
    tour.check('Alt+F4 puts the window away', !closed.visible || closed.iconic, {
      visible: closed.visible,
    });
  } finally {
    cdp.close();
  }
  return { shots: tour.shots, checks: tour.checks, notes: tour.notes };
}

async function main() {
  const args = process.argv.slice(2);
  const getArg = (name, fallback = '') => {
    const idx = args.indexOf(name);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
  };
  const result = await runTour({
    cdpPort: Number(getArg('--cdp-port', '9222')),
    expectOrigin: getArg('--expect-origin', ''),
    pid: Number(getArg('--pid', '0')),
    outDir: getArg('--out-dir', 'win-chrome-tour'),
  });
  const summary = getArg(
    '--summary',
    path.join(getArg('--out-dir', 'win-chrome-tour'), 'chrome-tour.json'),
  );
  fs.writeFileSync(summary, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  for (const check of result.checks) {
    console.log(`${check.ok ? 'PASS' : 'FAIL'}${check.gate ? ' [gate]' : ''}  ${check.name}`);
  }
  if (result.checks.some((check) => check.gate && !check.ok)) process.exitCode = 1;
}

const isEntry =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntry) {
  main().catch((err) => {
    console.error(err?.stack || err?.message || String(err));
    process.exit(1);
  });
}
