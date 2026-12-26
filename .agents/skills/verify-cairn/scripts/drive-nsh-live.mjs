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
const AGENT_WAIT_MS = 300_000;
const SCRATCH_HOST_TOKEN = 'verify-cairn-scratch';

const CONNECTED = `import { expect, open, test } from "nsh/test";
import { readCachedBootstrap } from "./src/lib/offline-cache";

async function connected(app, url) {
  const saved = {
    getItem: async (key) => app.storage()[key] ?? null,
    setItem: async () => {},
    removeItem: async () => {},
  };
  for (let tries = 0; tries < 100; tries += 1) {
    if (await readCachedBootstrap(url, undefined, saved)) return;
    await app.wait(100);
  }
  throw new Error("the window never got an answer from " + url);
}
`;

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
  let ask = null;
  let steps = [];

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
    if (arg.startsWith('--ask=')) {
      ask = arg.slice('--ask='.length).trim();
      if (!ask) throw new Error('--ask requires the message to send');
      continue;
    }
    if (arg.startsWith('--steps=')) {
      steps = arg
        .slice('--steps='.length)
        .split(',')
        .map((step) => {
          const [, kind, target] = /^(wait|press):(.+)$/.exec(step.trim()) ?? [];
          if (!kind) throw new Error(`invalid step "${step}" (expected wait:<testID> or press:<testID>, or text:<words> for the testID)`);
          return { kind, target };
        });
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

  if (steps.length > 0 && !ask) throw new Error('--steps follows --ask');
  if (ask && target !== 'macos') throw new Error('--ask needs --target=macos: the headless host has no live stream');
  return { target, scheme, screens, dryRun, ask, steps };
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
  ask = null,
  steps = [],
}) {
  const expectedUrl = apiUrl.replace(/\/+$/, '');
  const hostValue = JSON.stringify({
    url: expectedUrl,
    token: SCRATCH_HOST_TOKEN,
    name: 'verify-cairn',
  });
  const screenSpecs = screens.map((id) => LIVE_SCREENS[id]);
  const standIns = captureScreenshots ? '' : '    modules: { os: { homedir: () => "/nobody" } },\n';
  const askLines = (spec) => {
    if (!ask || spec.id !== 'coordinator') return '';
    const picture = (name) =>
      `  await app.wait(700);\n  await app.window("main").screenshot(${JSON.stringify(join(evidenceDir, `${name}-${scheme}.png`))});`;
    return [
      '  const replies = app.count("assistant-bubble");',
      `  await app.type("composer-input", ${JSON.stringify(ask)});`,
      '  await app.keyboard.press("Enter");',
      `  await app.waitFor("assistant-bubble >> nth=" + replies, { timeout: ${AGENT_WAIT_MS} });`,
      picture('ask-0-reply'),
      ...steps.flatMap(({ kind, target }, index) => [
        `  await app.waitFor(${JSON.stringify(target)}, { timeout: ${AGENT_WAIT_MS} });`,
        ...(kind === 'press' ? [`  await app.press(${JSON.stringify(target)});`] : []),
        picture(`ask-${index + 1}-${kind}-${target.replace(/[^\w-]+/g, '_')}`),
      ]),
    ].join('\n');
  };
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
    return `test(${JSON.stringify(`live ${spec.id} (${scheme})`)}, async () => {\n  const app = await open("./App.tsx", {\n    platform: "macos",\n    width: 1280,\n    height: 820,\n    colorScheme: ${JSON.stringify(scheme)},\n    network: "live",\n${standIns}    storage: { "cairn.host.v1": ${JSON.stringify(hostValue)}, "cairn.nsh.onboarding.done": "1" },\n  });\n  await app.waitFor("nav-coordinator");\n  await connected(app, ${JSON.stringify(expectedUrl)});\n${enterLines}\n${waitLines}\n${shotLines}\n${askLines(spec)}\n}${ask ? `, ${AGENT_WAIT_MS * (steps.length + 2)}` : ''});`;
  });

  return `${CONNECTED}\n${testBlocks.join('\n\n')}\n`;
}

export function resolveNshBinary() {
  const localBin = join(homedir(), '.local', 'bin', 'nsh');
  if (existsSync(localBin)) return localBin;
  return 'nsh';
}

function main() {
  const opts = parseDriveNshArgs(process.argv.slice(2));
  const stack = requireStack({ scriptRoot: SCRIPT_ROOT });
  if (opts.ask && !stack.record.realAgent)
    throw new Error('--ask needs a real agent: vp.mjs cleanup, then vp.mjs launch --real-agent');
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
      ask: opts.ask,
      steps: opts.steps,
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
        ask: opts.ask,
        steps: opts.steps,
        agent: opts.ask ? stack.record.realAgent : null,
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
