import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { enUSScene } from '../../apps/nsh/src/i18n/en-US/scene.ts';
import { zhCNScene } from '../../apps/nsh/src/i18n/zh-CN/scene.ts';
import { registrationStory } from './registration-story.mjs';

const apps = resolve(dirname(fileURLToPath(import.meta.url)), '../../apps');
const app = join(apps, 'nsh');

const STAND_INS = {
  'cairn/native':
    'export const Graphics: any = { hasCard: () => true };\nexport const LocalHost: any = { available: () => false };\nexport const Microphone: any = { present: () => false, allowed: () => false };\nexport const SystemVoice: any = { voices: () => [], record: async () => {} };\n' +
    'export const VersionUpdater: any = { currentInstallRoot: () => "", lastUpdateResultJson: () => "", shouldBackOff: () => false, verifyDownloadedArchive: async () => "", stageAndActivate: async () => ({ generation: "", root: "", outer: "", inner: "" }), launchStaged: async () => {}, scheduleQuitHandoff: async () => {}, markBootHealthy: async () => false };\n',
  'nsh-extra':
    'export const Speech: any = { available: async () => true };\nexport const Share: any = { share: async () => {} };\n',
};

const CODE_FONT = `<style>@font-face{font-family:"Cairn Mono";src:url("/fonts/jetbrains-mono-var.woff2") format("woff2");font-weight:100 800}</style><script>document.fonts.load('12px "Cairn Mono"')</script>`;

const TRANSIENT_NSH_DOWNLOAD_RE =
  /error download(?:ing)? the component[\s\S]*(?:io:|peer disconnected|connection reset|unexpected eof|timed? ?out|econnreset|etimedout|epipe|broken pipe|tls|dns|429|50[0234])/i;
const DEFAULT_PACKAGE_ATTEMPTS = 4;
const DEFAULT_PACKAGE_RETRY_DELAY_MS = 2000;

function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function isTransientNshDownloadError(output) {
  return typeof output === 'string' && TRANSIENT_NSH_DOWNLOAD_RE.test(output);
}

export function packageWebScene({
  cwd,
  outDir,
  maxAttempts = DEFAULT_PACKAGE_ATTEMPTS,
  baseDelayMs = DEFAULT_PACKAGE_RETRY_DELAY_MS,
  spawn = spawnSync,
  sleep = sleepSync,
  stdoutWrite = (chunk) => process.stdout.write(chunk),
  stderrWrite = (chunk) => process.stderr.write(chunk),
}) {
  const attempts = Math.max(1, maxAttempts);
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const result = spawn('nsh', ['package', '--target', 'web', '-o', outDir], {
      cwd,
      encoding: 'utf8',
    });
    const stdout = typeof result.stdout === 'string' ? result.stdout : '';
    const stderr = typeof result.stderr === 'string' ? result.stderr : '';
    if (stdout) stdoutWrite(stdout);
    if (stderr) stderrWrite(stderr);
    if (result.status === 0 && !result.error) return;
    const combined = [stderr, stdout, result.error?.message ?? ''].filter(Boolean).join('\n');
    if (attempt < attempts && isTransientNshDownloadError(combined)) {
      rmSync(outDir, { recursive: true, force: true });
      const delayMs = baseDelayMs * 2 ** (attempt - 1);
      stderrWrite(
        `[build-product-scene] transient nsh component download error (attempt ${attempt}/${attempts}), retrying in ${delayMs}ms...\n`,
      );
      sleep(delayMs);
      continue;
    }
    const detail = combined.trim() || `exit status ${result.status ?? 'unknown'}`;
    throw new Error(`nsh package --target web failed after ${attempt} attempt(s): ${detail}`);
  }
}

export function buildProductScene(outDir = join(app, '.nsh/product-scene')) {
  const out = resolve(outDir);
  const work = mkdtempSync(join(apps, '.product-scene-'));
  try {
    for (const part of ['src', 'assets', 'tokens.json'])
      cpSync(join(app, part), join(work, part), { recursive: true });
    for (const [locale, name, source] of [
      ['zh-CN', 'zhCNScene', zhCNScene],
      ['en-US', 'enUSScene', enUSScene],
    ]) {
      const copy = JSON.stringify(registrationStory(source, locale));
      writeFileSync(
        join(work, 'src/i18n', locale, 'scene.ts'),
        `export const ${name} = ${copy} as const;
`,
      );
    }
    const {
      tailwind,
      theme,
      resolve: resolving,
      version,
    } = JSON.parse(readFileSync(join(app, 'nsh.json'), 'utf8'));
    cpSync(new URL('./scene-host.mjs', import.meta.url), join(work, 'scene-host.mjs'));
    const alias = { ...resolving.alias };
    for (const [module, source] of Object.entries(STAND_INS)) {
      const file = `./stand-in-${module.replace('/', '-')}.ts`;
      writeFileSync(join(work, file), source);
      alias[module] = file;
    }
    writeFileSync(
      join(work, 'nsh.json'),
      JSON.stringify({
        name: 'Cairn',
        id: 'dev.cairn.scene',
        web: { host: './scene-host.mjs' },
        version,
        theme,
        tailwind: {
          ...tailwind,
          fontFamily: { mono: 'ui-monospace, Cascadia Mono, Cairn Mono, monospace' },
        },
        resolve: { alias },
      }),
    );
    cpSync(join(app, 'SceneApp.tsx'), join(work, 'App.tsx'));
    const made = join(work, '.package');
    packageWebScene({ cwd: work, outDir: made });
    cpSync(join(made, 'Cairn'), out, {
      recursive: true,
      filter: (file) => !/\.(?:br|gz)$/.test(file),
    });
    const page = join(out, 'index.html');
    writeFileSync(page, readFileSync(page, 'utf8').replace('</title>', `</title>\n${CODE_FONT}`));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return out;
}

export async function verifyProductScene(outDir) {
  const out = resolve(outDir);
  const browser = await chromium.launch({ channel: process.env.CI ? 'chrome' : undefined });
  try {
    const page = await browser.newPage();
    await page.route('https://scene.test/**', (route) => {
      const file = join(out, decodeURIComponent(new URL(route.request().url()).pathname));
      return existsSync(file) ? route.fulfill({ path: file }) : route.fulfill({ status: 404 });
    });
    await page.goto('https://scene.test/index.html', { referer: 'https://scene.test/?lang=en' });
    const status = page.locator('#status');
    await page.waitForFunction(() => {
      const shown = document.querySelector('#status');
      return shown?.hidden || shown?.querySelector('button');
    });
    if (await status.isVisible())
      throw new Error(`The homepage window does not open: ${await status.innerText()}`);
    console.log('The homepage window opens');
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = buildProductScene(process.argv[2]);
  await verifyProductScene(out);
}
