import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FEATURES, pagesOf, pathTo } from '../../apps/nsh/feature-map/map.ts';
import { SITUATIONS } from '../../apps/nsh/feature-map/world.ts';

const APP = join(dirname(fileURLToPath(import.meta.url)), '../../apps/nsh');
const USAGE = `Usage: node scripts/testing/nsh-feature-map.mjs <command>

  list                          every page and feature of the client
  show <id>                     how to get there, how to use it, where its code is
  shots <id|all>... [--light|--dark] [--out <dir>] [--target macos|windows]
                                walk there in the real host and save a picture
  changed <base>                the pages whose code differs from <base>
`;

const said = (step) =>
  'press' in step
    ? `press ${step.press}`
    : 'rightClick' in step
      ? `right-click ${step.rightClick}`
      : 'hover' in step
        ? `hover ${step.hover}`
        : 'switchOn' in step
          ? `switch on ${step.switchOn}`
          : 'choose' in step
            ? `choose「${step.choose}」in the menu`
            : 'link' in step
              ? `open ${step.link}`
              : 'key' in step
                ? `press the keys ${step.key}`
                : `type ${JSON.stringify(step.type)} into ${step.into}`;

const needsStandIns = (id) =>
  pathTo(id).some(
    (stop) =>
      stop.start === 'signed-out' ||
      (stop.given && SITUATIONS[stop.given].modules) ||
      stop.enter.some((step) => 'switchOn' in step),
  );

const MOST = 12;

function changed(base) {
  const diff = spawnSync('git', ['diff', '--name-only', `${base}...HEAD`], {
    cwd: APP,
    encoding: 'utf8',
  });
  if (diff.status !== 0) throw new Error(diff.stderr);
  const pages = pagesOf(diff.stdout.split('\n')).filter((id) => !needsStandIns(id));
  if (pages.length > MOST)
    process.stderr.write(`Only the first ${MOST}; left out: ${pages.slice(MOST).join(', ')}\n`);
  process.stdout.write(`${pages.slice(0, MOST).join(' ')}\n`);
}

const way = (id) => pathTo(id).flatMap((stop) => stop.enter.map(said));

function show(id) {
  const feature = pathTo(id).at(-1);
  const start = pathTo(id)[0].start === 'signed-out' ? 'signed out' : 'signed in, main window';
  const given = pathTo(id)
    .map((stop) => stop.given)
    .find(Boolean);
  const lines = [
    `${feature.id} — ${feature.title}`,
    `start: ${start}`,
    ...(given ? [`given: ${given.replaceAll('-', ' ')}`] : []),
    ...way(id).map((step, i) => `  ${i + 1}. ${step}`),
    `arrived when: ${feature.shows} shows${feature.window ? ` (window ${feature.window})` : ''}`,
    `use: ${feature.use}`,
    `code: ${feature.code.map((file) => `apps/nsh/${file}`).join(', ')}`,
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

function shots(args) {
  const outAt = args.indexOf('--out');
  const out = outAt >= 0 ? args[outAt + 1] : join(APP, 'target/feature-map');
  const schemes = args.includes('--light')
    ? ['light']
    : args.includes('--dark')
      ? ['dark']
      : ['light', 'dark'];
  const targetAt = args.indexOf('--target');
  const target = targetAt >= 0 ? args[targetAt + 1] : 'macos';
  const values = [outAt, targetAt].filter((at) => at >= 0).map((at) => at + 1);
  const named = args.filter((arg, i) => !arg.startsWith('--') && !values.includes(i));
  const known = new Set(FEATURES.map((feature) => feature.id));
  const asked = named.includes('all') ? [...known] : named.filter((id) => known.has(id));
  const unknown = named.filter((id) => id !== 'all' && !known.has(id));
  if (unknown.length > 0) process.stdout.write(`Not in the map: ${unknown.join(', ')}\n`);
  const ids = asked.filter((id) => !needsStandIns(id));
  if (ids.length < asked.length)
    process.stdout.write(
      `Left out, the development host cannot stand in for them: ${asked.filter(needsStandIns).join(', ')}\n`,
    );
  if (ids.length === 0) {
    process.stderr.write(USAGE);
    return 2;
  }
  mkdirSync(out, { recursive: true });
  const entry = join(APP, 'feature-map', `Shots${process.pid}.test.tsx`);
  writeFileSync(
    entry,
    `import { expect, test } from "nsh/test";
import { pathTo } from "./map";
import { visit } from "./walk";
for (const colorScheme of ${JSON.stringify(schemes)} as const)
  for (const id of ${JSON.stringify(ids)})
    test(colorScheme + " " + id, async () => {
      const feature = pathTo(id).at(-1)!;
      const app = await visit(feature, { colorScheme, platform: ${JSON.stringify(target)} });
      await app.wait(700);
      const page = feature.window ?? "main";
      for (const shown of app.windowIds().filter((shown) => shown === page || !["main", "settings"].includes(shown))) {
        const part = shown === page ? "" : "-" + shown.replace(/[^a-z0-9-]/gi, "_");
        const picture = await app.window(shown).screenshot(${JSON.stringify(out)} + "/" + id + part + "-" + colorScheme + ".png");
        expect(picture.byteLength).toBeGreaterThan(256);
      }
    });
`,
  );
  try {
    const run = spawnSync(
      'nsh',
      [
        'test',
        relative(APP, entry),
        '--target',
        target,
        ...(target === 'windows' ? ['--foreground'] : []),
      ],
      {
        cwd: APP,
        stdio: ['ignore', 'inherit', 'inherit'],
      },
    );
    process.stdout.write(`pictures: ${out}\n`);
    return run.status ?? 1;
  } finally {
    rmSync(entry);
  }
}

const [command, ...args] = process.argv.slice(2);
if (command === 'list') {
  for (const feature of FEATURES)
    process.stdout.write(`${feature.id.padEnd(26)}${feature.title}\n`);
} else if (command === 'show' && args[0]) show(args[0]);
else if (command === 'changed' && args[0]) changed(args[0]);
else if (command === 'shots') process.exitCode = shots(args);
else {
  process.stderr.write(USAGE);
  process.exitCode = 2;
}
