#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { requireStack } from './stack-record.mjs';

const SCRIPT_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const VALID_TARGETS = new Set(['macos', 'headless']);
const VALID_SCHEMES = new Set(['light', 'dark']);
const SCRATCH_HOST_TOKEN = 'verify-cairn-scratch';

export const LIVE_SCREENS = {
  coordinator: {
    id: 'coordinator',
    window: 'main',
    enter: [{ press: 'nav-coordinator' }],
    waitFor: ['sidebar', 'nav-coordinator', 'composer-input'],
  },
  settings: {
    id: 'settings',
    window: 'settings',
    enter: [{ key: 'mod+,' }],
    waitFor: ['settings-window'],
  },
};

export function parseDriveNshArgs(argv, { platform = process.platform } = {}) {
  let target = platform === 'darwin' ? 'macos' : 'headless';
  let scheme = 'light';
  let screens = ['coordinator'];
  let dryRun = false;

  for (const arg of argv) {
    if (arg === '--foreground' || arg.startsWith('--foreground=')) {
      throw new Error('--foreground is forbidden; run nsh test in the background so it never steals focus');
    }
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg.startsWith('--target=')) {
      target = arg.slice('--target='.length);
      if (!VALID_TARGETS.has(target)) {
        throw new Error(`invalid --target "${target}" (expected macos or headless)`);
      }
      continue;
    }
    if (arg.startsWith('--scheme=')) {
      scheme = arg.slice('--scheme='.length);
      if (!VALID_SCHEMES.has(scheme)) {
        throw new Error(`invalid --scheme "${scheme}" (expected light or dark)`);
      }
      continue;
    }
    if (arg.startsWith('--screens=')) {
      const parsed = arg
        .slice('--screens='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (parsed.length === 0) {
        throw new Error('--screens requires at least one screen id');
      }
      for (const name of parsed) {
        if (!Object.hasOwn(LIVE_SCREENS, name)) {
          throw new Error(
            `unknown screen "${name}" (expected one of: ${Object.keys(LIVE_SCREENS).join(', ')})`,
          );
        }
      }
      screens = parsed;
      continue;
    }
    throw new Error(`unknown argument "${arg}"`);
  }

  return { target, scheme, screens, dryRun };
}

export function buildNshTestArgs({ testRelPath, target }) {
  if (!VALID_TARGETS.has(target)) {
    throw new Error(`invalid target "${target}" (expected macos or headless)`);
  }
  if (target === 'macos') {
    return ['test', testRelPath, '--target', 'macos'];
  }
  return ['test', testRelPath];
}

export function buildLiveHarnessSource({
  apiUrl,
  evidenceDir,
  scheme = 'light',
  screens = ['coordinator'],
  captureScreenshots = true,
}) {
  const expectedUrl = apiUrl.replace(/\/+$/, '');
  const hostValue = JSON.stringify({
    id: expectedUrl,
    url: expectedUrl,
    token: SCRATCH_HOST_TOKEN,
    name: 'verify-cairn',
    source: 'paired',
  });
  const screenSpecs = screens.map((id) => LIVE_SCREENS[id]);
  const standIns = captureScreenshots ? '' : '    modules: { os: { homedir: () => "/nobody" } },\n';
  const testBlocks = screenSpecs.map((spec) => {
    const enterLines = spec.enter
      .map((step) =>
        'press' in step
          ? `  await app.waitFor(${JSON.stringify(step.press)});\n  await app.press(${JSON.stringify(step.press)});`
          : `  await app.keyboard.press(${JSON.stringify(step.key)});`,
      )
      .join('\n');
    const waitLines = spec.waitFor
      .map((testId) => `  await app.waitFor(${JSON.stringify(testId)});`)
      .join('\n');
    const shotLines = captureScreenshots
      ? `  await app.wait(700);\n  const shotPath = ${JSON.stringify(join(evidenceDir, `${spec.id}-${scheme}.png`))};\n  const picture = await app.window(${JSON.stringify(spec.window)}).screenshot(shotPath);\n  expect(picture.byteLength).toBeGreaterThan(1024);`
      : '';
    return `test(${JSON.stringify(`live ${spec.id} (${scheme})`)}, async () => {\n  const app = await open("./App.tsx", {\n    platform: "macos",\n    width: 1280,\n    height: 820,\n    colorScheme: ${JSON.stringify(scheme)},\n    network: "live",\n${standIns}    storage: { "cairn.host.v1": ${JSON.stringify(hostValue)}, "cairn.nsh.onboarding.done": "1" },\n  });\n  await app.waitFor("nav-coordinator");\n  await app.waitUntil(() => Boolean(app.storage()["cairn.cache.bootstrap"]));\n  const connected = JSON.parse(app.storage()["cairn.cache.bootstrap"] ?? "{}");\n  expect(connected.hostUrl).toBe(${JSON.stringify(expectedUrl)});\n${enterLines}\n${waitLines}\n${shotLines}\n});`;
  });

  return `import { expect, open, test } from "nsh/test";\n\n${testBlocks.join('\n\n')}\n`;
}

export function resolveNshBinary() {
  const localBin = join(homedir(), '.local', 'bin', 'nsh');
  if (existsSync(localBin)) return localBin;
  return 'nsh';
}

function main() {
  const opts = parseDriveNshArgs(process.argv.slice(2));
  const stack = requireStack({ scriptRoot: SCRIPT_ROOT });
  const appDir = join(stack.root, 'apps', 'nsh');
  if (!existsSync(join(appDir, 'App.tsx'))) {
    console.error(`drive-nsh-live: apps/nsh/App.tsx not found in ${stack.root}`);
    process.exit(1);
  }

  const evidenceDir =
    process.env.VERIFY_EVIDENCE_DIR ??
    join(SCRIPT_ROOT, '.claude', 'verify-evidence', `nsh-live-${Date.now()}`);
  const testFile = join(appDir, `VerifyCairnLive${process.pid}.test.tsx`);
  const testRelPath = relative(appDir, testFile);
  const nshArgs = buildNshTestArgs({ testRelPath, target: opts.target });
  const captureScreenshots = opts.target === 'macos';

  if (opts.dryRun) {
    console.log(
      JSON.stringify(
        {
          apiUrl: stack.api,
          target: opts.target,
          scheme: opts.scheme,
          screens: opts.screens,
          captureScreenshots,
          nshArgs,
          evidenceDir,
        },
        null,
        2,
      ),
    );
    return;
  }

  mkdirSync(evidenceDir, { recursive: true });
  writeFileSync(
    testFile,
    buildLiveHarnessSource({
      apiUrl: stack.api,
      evidenceDir,
      scheme: opts.scheme,
      screens: opts.screens,
      captureScreenshots,
    }),
  );

  let status = 1;
  try {
    const run = spawnSync(resolveNshBinary(), nshArgs, {
      cwd: appDir,
      stdio: 'inherit',
      env: {
        ...process.env,
        PATH: `${join(homedir(), '.local', 'bin')}:${process.env.PATH ?? ''}`,
      },
    });
    status = run.status ?? 1;
  } finally {
    rmSync(testFile, { force: true });
  }

  const screenshots = captureScreenshots
    ? opts.screens.map((id) => `${id}-${opts.scheme}.png`)
    : [];
  writeFileSync(
    join(evidenceDir, 'nsh-live-summary.json'),
    `${JSON.stringify(
      {
        apiUrl: stack.api,
        target: opts.target,
        scheme: opts.scheme,
        screens: opts.screens,
        screenshots,
        exitCode: status,
      },
      null,
      2,
    )}\n`,
  );
  process.exit(status);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main();
}
