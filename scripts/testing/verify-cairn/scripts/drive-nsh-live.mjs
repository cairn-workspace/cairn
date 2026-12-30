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
const VALID_WALK_STAGES = new Set(['reply', 'tools', 'tasks']);
const DEFAULT_WALK_STAGES = ['reply', 'tools', 'tasks'];
const DEFAULT_WAIT_TIMEOUT_MS = 120_000;
const MIN_WAIT_TIMEOUT_MS = 1000;
const WALK_MARK = 'AGENT_WALK ';
const SCRATCH_HOST_TOKEN = 'verify-cairn-scratch';

const CONNECTED = `import { readCachedBootstrap } from "./src/lib/offline-cache";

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
  let send = null;
  let walk = null;
  let until = null;
  let waitTimeoutMs = DEFAULT_WAIT_TIMEOUT_MS;

  for (const arg of argv) {
    if (arg === '--foreground' || arg.startsWith('--foreground=')) {
      throw new Error(
        '--foreground is forbidden; run nsh test in the background so it never steals focus',
      );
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
    if (arg.startsWith('--send=')) {
      const value = arg.slice('--send='.length).trim();
      if (value.length === 0) {
        throw new Error('--send requires a non-empty message');
      }
      send = value;
      continue;
    }
    if (arg.startsWith('--until=')) {
      until = arg.slice('--until='.length).trim();
      if (until.length === 0) throw new Error('--until requires a testID or text:<words>');
      continue;
    }
    if (arg.startsWith('--walk=')) {
      const parsed = arg
        .slice('--walk='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (parsed.length === 0) {
        throw new Error('--walk requires at least one stage (reply, tools, tasks)');
      }
      for (const stage of parsed) {
        if (!VALID_WALK_STAGES.has(stage)) {
          throw new Error(
            `unknown --walk stage "${stage}" (expected one of: ${DEFAULT_WALK_STAGES.join(', ')})`,
          );
        }
      }
      walk = parsed;
      continue;
    }
    if (arg.startsWith('--wait-timeout-ms=')) {
      const parsed = Number(arg.slice('--wait-timeout-ms='.length));
      if (!Number.isInteger(parsed) || parsed < MIN_WAIT_TIMEOUT_MS) {
        throw new Error(
          `invalid --wait-timeout-ms "${arg.slice('--wait-timeout-ms='.length)}" (expected integer >= ${MIN_WAIT_TIMEOUT_MS})`,
        );
      }
      waitTimeoutMs = parsed;
      continue;
    }
    throw new Error(`unknown argument "${arg}"`);
  }

  const resolvedWalk = walk ?? (send !== null ? [...DEFAULT_WALK_STAGES] : []);
  return { target, scheme, screens, dryRun, send, walk: resolvedWalk, waitTimeoutMs, until };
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

function buildAgentWalkBlock({
  expectedUrl,
  hostValue,
  standIns,
  evidenceDir,
  scheme,
  captureScreenshots,
  send,
  walk,
  waitTimeoutMs,
  until,
}) {
  const afterReplyShot = join(evidenceDir, `agent-after-reply-${scheme}.png`);
  const settledShot = join(evidenceDir, `agent-settled-${scheme}.png`);
  const testTimeoutMs = waitTimeoutMs * (until === null ? 2 : 3) + 30_000;
  const untilShot = join(evidenceDir, `agent-until-${scheme}.png`);
  const untilLines =
    until === null
      ? ''
      : `  await app.waitFor(${JSON.stringify(until)}, { timeout: ${waitTimeoutMs} });${
          captureScreenshots
            ? `\n  await app.wait(500);\n  await app.window("main").screenshot(${JSON.stringify(untilShot)});\n  screenshots.push(${JSON.stringify(`agent-until-${scheme}.png`)});`
            : ''
        }`;
  const captureReplyLine = captureScreenshots
    ? `  await app.wait(500);\n  const replyShot = await app.window("main").screenshot(${JSON.stringify(afterReplyShot)});\n  expect(replyShot.byteLength).toBeGreaterThan(1024);\n  screenshots.push(${JSON.stringify(`agent-after-reply-${scheme}.png`)});`
    : '';
  const captureSettledLine = captureScreenshots
    ? `  await app.wait(500);\n  const settledShot = await app.window("main").screenshot(${JSON.stringify(settledShot)});\n  expect(settledShot.byteLength).toBeGreaterThan(1024);\n  screenshots.push(${JSON.stringify(`agent-settled-${scheme}.png`)});`
    : '';

  return `test(${JSON.stringify(`live agent walk (${scheme})`)}, async () => {
  const screenshots: string[] = [];
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: ${JSON.stringify(scheme)},
    network: "live",
${standIns}    storage: { "cairn.host.v1": ${JSON.stringify(hostValue)}, "cairn.nsh.onboarding.done": "1" },
  });
  await app.waitFor("nav-coordinator");
  await connected(app, ${JSON.stringify(expectedUrl)});
  await app.press("nav-coordinator");
  await app.waitFor("composer-input");
  const earlier = app.count("assistant-bubble");
  const replied = () => app.count("assistant-bubble") > earlier;
  await app.type("composer-input", ${JSON.stringify(send)});
  await app.press("composer-send-btn");

  const stages = new Set(${JSON.stringify(walk)});
  let seenTools = false;
  let seenTasks = false;
  const sampleActivity = () => {
    if (app.shows("work-tool-row") || app.shows("work-tool-card")) seenTools = true;
    if (app.shows("task-group") || app.shows("task-pages") || app.shows("task-origin-link")) seenTasks = true;
  };

  await app.waitUntil(
    () => {
      sampleActivity();
      return replied() || app.shows("live-reply") || seenTools || seenTasks;
    },
    { timeout: ${waitTimeoutMs} },
  );
${captureReplyLine}

  await app.waitUntil(
    () => {
      sampleActivity();
      return !app.shows("composer-stop-btn") && (replied() || seenTools || seenTasks);
    },
    { timeout: ${waitTimeoutMs} },
  );
  sampleActivity();
${captureSettledLine}
${untilLines}

  const walkResult = {
    message: ${JSON.stringify(send)},
    walk: ${JSON.stringify(walk)},
    replyVisible: replied() || app.shows("live-reply"),
    toolsVisible: seenTools,
    tasksVisible: seenTasks,
    settled: !app.shows("composer-stop-btn"),
    screenshots,
    textSample: app.texts().slice(-20),
  };
  console.log(${JSON.stringify(WALK_MARK)} + JSON.stringify(walkResult));
  if (stages.has("reply")) expect(walkResult.replyVisible).toBe(true);
  expect(walkResult.settled).toBe(true);
}, ${testTimeoutMs});`;
}

export function buildLiveHarnessSource({
  apiUrl,
  evidenceDir,
  scheme = 'light',
  screens = ['coordinator'],
  captureScreenshots = true,
  send = null,
  walk = [],
  waitTimeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
  until = null,
}) {
  const expectedUrl = apiUrl.replace(/\/+$/, '');
  const hostValue = JSON.stringify({
    url: expectedUrl,
    token: SCRATCH_HOST_TOKEN,
    name: 'verify-cairn',
  });
  const standIns = captureScreenshots ? '' : '    modules: { os: { homedir: () => "/nobody" } },\n';

  if (send !== null) {
    const walkBlock = buildAgentWalkBlock({
      expectedUrl,
      hostValue,
      standIns,
      evidenceDir,
      scheme,
      captureScreenshots,
      send,
      walk: walk.length > 0 ? walk : DEFAULT_WALK_STAGES,
      waitTimeoutMs,
      until,
    });
    return `import { expect, open, test } from "nsh/test";\n${CONNECTED}\n${walkBlock}\n`;
  }

  const screenSpecs = screens.map((id) => LIVE_SCREENS[id]);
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
    return `test(${JSON.stringify(`live ${spec.id} (${scheme})`)}, async () => {\n  const app = await open("./App.tsx", {\n    platform: "macos",\n    width: 1280,\n    height: 820,\n    colorScheme: ${JSON.stringify(scheme)},\n    network: "live",\n${standIns}    storage: { "cairn.host.v1": ${JSON.stringify(hostValue)}, "cairn.nsh.onboarding.done": "1" },\n  });\n  await app.waitFor("nav-coordinator");\n  await connected(app, ${JSON.stringify(expectedUrl)});\n${enterLines}\n${waitLines}\n${shotLines}\n});`;
  });

  return `import { expect, open, test } from "nsh/test";\n${CONNECTED}\n${testBlocks.join('\n\n')}\n`;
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
          send: opts.send,
          walk: opts.walk,
          waitTimeoutMs: opts.waitTimeoutMs,
          until: opts.until,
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
      send: opts.send,
      walk: opts.walk,
      waitTimeoutMs: opts.waitTimeoutMs,
      until: opts.until,
    }),
  );

  let status = 1;
  let walkResult = null;
  try {
    const run = spawnSync(resolveNshBinary(), nshArgs, {
      cwd: appDir,
      stdio: ['inherit', 'pipe', 'inherit'],
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env,
        PATH: `${join(homedir(), '.local', 'bin')}:${process.env.PATH ?? ''}`,
      },
    });
    process.stdout.write(run.stdout ?? '');
    const line = run.stdout?.split('\n').find((text) => text.includes(WALK_MARK));
    if (line) walkResult = JSON.parse(line.slice(line.indexOf(WALK_MARK) + WALK_MARK.length));
    status = run.status ?? 1;
  } finally {
    rmSync(testFile, { force: true });
  }

  const screenshots =
    opts.send !== null
      ? (walkResult?.screenshots ?? [])
      : captureScreenshots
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
        send: opts.send,
        walk: opts.walk,
        walkResult,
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
