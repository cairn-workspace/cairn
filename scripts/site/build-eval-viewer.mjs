import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packageWebScene } from './build-product-scene.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const app = join(root, 'apps/nsh');
const outDir = resolve(process.argv[2] ?? join(root, 'site/public/eval-viewer'));

const STAND_INS = {
  'cairn/native':
    'export const Graphics: any = { hasCard: () => true };\nexport const LocalHost: any = { available: () => false };\nexport const Microphone: any = { present: () => false, allowed: () => false };\nexport const SystemVoice: any = { voices: () => [], record: async () => {} };\n' +
    'export const VersionUpdater: any = { currentInstallRoot: () => "", lastUpdateResultJson: () => "", shouldBackOff: () => false, verifyDownloadedArchive: async () => "", stageAndActivate: async () => ({ generation: "", root: "", outer: "", inner: "" }), launchStaged: async () => {}, scheduleQuitHandoff: async () => {}, markBootHealthy: async () => false };\n',
  'nsh-extra':
    'export const Speech: any = { available: async () => true };\nexport const Share: any = { share: async () => {} };\n',
};

const CODE_FONT = `<style>@font-face{font-family:"Cairn Mono";src:url("/fonts/jetbrains-mono-var.woff2") format("woff2");font-weight:100 800}</style><script>document.fonts.load('12px "Cairn Mono"')</script>`;

const work = mkdtempSync(join(root, 'apps/.eval-viewer-'));
try {
  for (const part of ['src', 'assets', 'tokens.json']) {
    cpSync(join(app, part), join(work, part), { recursive: true });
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
      name: 'CairnEvalViewer',
      id: 'dev.cairn.evalviewer',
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
  cpSync(join(app, 'EvalSessionApp.tsx'), join(work, 'App.tsx'));
  const made = join(work, '.package');
  packageWebScene({ cwd: work, outDir: made });
  rmSync(outDir, { recursive: true, force: true });
  cpSync(join(made, 'CairnEvalViewer'), outDir, {
    recursive: true,
    filter: (file) => !/\.(?:br|gz)$/.test(file),
  });
  const page = join(outDir, 'index.html');
  writeFileSync(page, readFileSync(page, 'utf8').replace('</title>', `</title>\n${CODE_FONT}`));
  console.log(`EVAL_VIEWER_BUILT=${outDir}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
