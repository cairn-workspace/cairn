import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { FEATURES, pagesOf, pathTo } from '../../apps/nsh/feature-map/map.ts';
import { SITUATIONS } from '../../apps/nsh/feature-map/world.ts';

const APP = join(dirname(fileURLToPath(import.meta.url)), '../../apps/nsh');
const USAGE = `Usage: node scripts/testing/nsh-feature-map.mjs <command>

  list                          every page and feature of the client
  show <id>                     how to get there, how to use it, where its code is
  shots <id|all>... [--light|--dark] [--out <dir>] [--target macos|windows]
                                walk there in the real host and save a picture
  e2e [<id|all>...] [--light|--dark] [--report <path>] [--target macos|windows]
                                walk every registered feature in Light/Dark mode and emit a pass/fail report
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
      stop.on === 'phone' ||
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
  const [first] = pathTo(id);
  const start =
    first.on === 'phone'
      ? 'signed in, on a phone'
      : first.start === 'signed-out'
        ? 'signed out'
        : 'signed in, main window';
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

export function buildE2ePlan(args, features = FEATURES) {
  const reportAt = args.indexOf('--report');
  const reportPath =
    reportAt >= 0 && args[reportAt + 1]
      ? resolve(args[reportAt + 1])
      : join(APP, 'target/feature-map/e2e-report.json');
  const targetAt = args.indexOf('--target');
  const target = targetAt >= 0 && args[targetAt + 1] ? args[targetAt + 1] : 'macos';
  const schemes = args.includes('--light')
    ? ['light']
    : args.includes('--dark')
      ? ['dark']
      : ['light', 'dark'];
  const values = [reportAt, targetAt].filter((at) => at >= 0).map((at) => at + 1);
  const named = args.filter((arg, i) => !arg.startsWith('--') && !values.includes(i));
  const known = new Set(features.map((feature) => feature.id));
  const wantsAll = named.length === 0 || named.includes('all');
  const ids = wantsAll ? [...known] : named.filter((id) => known.has(id));
  const unknown = named.filter((id) => id !== 'all' && !known.has(id));
  return { ids, unknown, schemes, target, reportPath };
}

export const E2E_RESULT_PREFIX = '__FEATURE_MAP_E2E_RESULT__=';

export function parseE2eResultsFromOutput(output) {
  const results = [];
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const idx = line.indexOf(E2E_RESULT_PREFIX);
    if (idx === -1) continue;
    try {
      results.push(JSON.parse(line.slice(idx + E2E_RESULT_PREFIX.length)));
    } catch {}
  }
  return results;
}

export function generateE2eTestSource({ ids, schemes, target }) {
  return `import { expect, test } from "nsh/test";
import { pathTo } from "./map";
import { auditFeature } from "./walk";

for (const colorScheme of ${JSON.stringify(schemes)} as const) {
  for (const id of ${JSON.stringify(ids)}) {
    test(colorScheme + " " + id, async () => {
      const feature = pathTo(id).at(-1)!;
      const result = await auditFeature(feature, {
        colorScheme,
        platform: ${JSON.stringify(target)},
      });
      console.log(${JSON.stringify(E2E_RESULT_PREFIX)} + JSON.stringify(result));
      expect(result.consoleErrors).toEqual([]);
      expect(result.error).toBeNull();
      expect(result.status).toBe("pass");
    });
  }
}
`;
}

export function summarizeE2eReport(rawResults, requestedFeatures, meta = {}) {
  const schemes = meta.schemes ?? ['light', 'dark'];
  const byKey = new Map();
  for (const item of rawResults) {
    byKey.set(`${item.id}::${item.colorScheme}`, item);
  }
  const featuresMap = {};
  let passedFeatures = 0;
  let failedFeatures = 0;
  let totalChecks = 0;
  let passedChecks = 0;
  let failedChecks = 0;
  let consoleErrorCount = 0;

  for (const feature of requestedFeatures) {
    const schemeResults = {};
    let featurePassed = true;
    for (const scheme of schemes) {
      totalChecks += 1;
      const found = byKey.get(`${feature.id}::${scheme}`);
      if (!found) {
        featurePassed = false;
        failedChecks += 1;
        schemeResults[scheme] = {
          status: 'fail',
          durationMs: 0,
          consoleErrors: [],
          error: `missing ${scheme} run result`,
        };
        continue;
      }
      const errors = Array.isArray(found.consoleErrors) ? found.consoleErrors : [];
      consoleErrorCount += errors.length;
      const passed = found.status === 'pass' && errors.length === 0 && !found.error;
      if (passed) passedChecks += 1;
      else {
        failedChecks += 1;
        featurePassed = false;
      }
      schemeResults[scheme] = {
        status: passed ? 'pass' : 'fail',
        durationMs: typeof found.durationMs === 'number' ? found.durationMs : 0,
        consoleErrors: errors,
        error: found.error ?? (errors.length > 0 ? errors[0] : null),
      };
    }
    if (featurePassed) passedFeatures += 1;
    else failedFeatures += 1;
    featuresMap[feature.id] = {
      id: feature.id,
      title: feature.title,
      status: featurePassed ? 'pass' : 'fail',
      schemes: schemeResults,
    };
  }

  return {
    ok: failedFeatures === 0 && totalChecks > 0,
    generatedAt: meta.generatedAt ?? new Date().toISOString(),
    target: meta.target ?? 'macos',
    themes: schemes,
    summary: {
      totalFeatures: requestedFeatures.length,
      passedFeatures,
      failedFeatures,
      totalChecks,
      passedChecks,
      failedChecks,
      consoleErrorCount,
    },
    features: featuresMap,
  };
}

export function formatE2eMarkdown(report) {
  const header = [
    `# Feature Map Click-Through E2E Report (${report.ok ? 'PASS' : 'FAIL'})`,
    '',
    `- Features: ${report.summary.passedFeatures}/${report.summary.totalFeatures} passed (${report.summary.failedFeatures} failed)`,
    `- Checks (${report.themes.join(' + ')}): ${report.summary.passedChecks}/${report.summary.totalChecks} passed`,
    `- Console errors: ${report.summary.consoleErrorCount}`,
    '',
    `| Feature ID | Status | ${report.themes.map((t) => t.toUpperCase()).join(' | ')} | Detail |`,
    `| --- | --- | ${report.themes.map(() => '---').join(' | ')} | --- |`,
  ];
  const rows = Object.values(report.features).map((entry) => {
    const schemeCells = report.themes.map((t) =>
      entry.schemes[t]?.status === 'pass' ? 'PASS' : 'FAIL',
    );
    const firstError = report.themes.map((t) => entry.schemes[t]?.error).find(Boolean) ?? '';
    return `| ${entry.id} | ${entry.status.toUpperCase()} | ${schemeCells.join(' | ')} | ${firstError} |`;
  });
  return [...header, ...rows].join('\n');
}

export function runE2e(args) {
  const plan = buildE2ePlan(args, FEATURES);
  if (plan.unknown.length > 0) {
    process.stdout.write(`Not in the map: ${plan.unknown.join(', ')}\n`);
  }
  if (plan.ids.length === 0) {
    process.stderr.write(USAGE);
    return 2;
  }
  mkdirSync(dirname(plan.reportPath), { recursive: true });
  const entry = join(APP, 'feature-map', `E2eWalk${process.pid}.test.tsx`);
  writeFileSync(
    entry,
    generateE2eTestSource({
      ids: plan.ids,
      schemes: plan.schemes,
      target: plan.target,
    }),
  );
  try {
    const run = spawnSync('nsh', ['test', relative(APP, entry)], {
      cwd: APP,
      encoding: 'utf8',
    });
    const rawResults = parseE2eResultsFromOutput(`${run.stdout ?? ''}\n${run.stderr ?? ''}`);
    const requestedFeatures = plan.ids
      .map((id) => FEATURES.find((f) => f.id === id))
      .filter(Boolean);
    const report = summarizeE2eReport(rawResults, requestedFeatures, {
      schemes: plan.schemes,
      target: plan.target,
    });
    writeFileSync(plan.reportPath, JSON.stringify(report, null, 2));
    process.stdout.write(`${formatE2eMarkdown(report)}\nreport: ${plan.reportPath}\n`);
    return report.ok ? 0 : 1;
  } finally {
    rmSync(entry, { force: true });
  }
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
      const path = ${JSON.stringify(out)} + "/" + id + "-" + colorScheme + ".png";
      const picture = await app.window(feature.window ?? "main").screenshot(path);
      expect(picture.byteLength).toBeGreaterThan(1024);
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

function main(argv) {
  const [command, ...args] = argv;
  if (command === 'list') {
    for (const feature of FEATURES)
      process.stdout.write(`${feature.id.padEnd(26)}${feature.title}\n`);
    return 0;
  }
  if (command === 'show' && args[0]) {
    show(args[0]);
    return 0;
  }
  if (command === 'changed' && args[0]) {
    changed(args[0]);
    return 0;
  }
  if (command === 'shots') return shots(args);
  if (command === 'e2e') return runE2e(args);
  process.stderr.write(USAGE);
  return 2;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2));
}
