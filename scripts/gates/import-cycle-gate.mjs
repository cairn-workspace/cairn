#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cruise as cruiseDependencyGraph } from 'dependency-cruiser';
import extractDepcruiseOptions from 'dependency-cruiser/config-utl/extract-depcruise-options';

export const MIN_MODULES = 3000;

const DEFAULT_TARGETS = ['apps', 'packages', 'scripts', 'infra'];
const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

function toPosixPath(filePath) {
  return String(filePath).replaceAll('\\', '/');
}

function parseMinInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  const parsed = Number.parseInt(String(raw), 10);
  if (Number.isNaN(parsed) || parsed < 0) {
    throw new Error(`Invalid minimum module count: ${raw}`);
  }
  return parsed;
}

function isCircularViolation(violation) {
  return Array.isArray(violation?.cycle) && violation.cycle.length > 0;
}

function cycleNodeName(node) {
  return toPosixPath(typeof node === 'string' ? node : (node?.name ?? ''));
}

export function violationKeys(violations = []) {
  const keys = [];
  for (const v of violations) {
    if (!v || v.rule?.severity === 'ignore') {
      continue;
    }
    const from = toPosixPath(v.from ?? '');
    if (isCircularViolation(v)) {
      const cycleChain = v.cycle.map(cycleNodeName).join(' → ');
      keys.push(`${from} → ${cycleChain}`);
    } else {
      const ruleName = v.rule?.name ?? 'rule';
      const to = toPosixPath(v.to ?? '');
      keys.push(`[${ruleName}] ${from} → ${to}`);
    }
  }
  return [...new Set(keys)].sort();
}

export function partitionViolations(violations = []) {
  const circular = [];
  const nonCircularErrors = [];
  for (const v of violations) {
    if (!v || v.rule?.severity === 'ignore') {
      continue;
    }
    if (isCircularViolation(v)) {
      circular.push(v);
    } else if ((v.rule?.severity ?? 'error') === 'error') {
      nonCircularErrors.push(v);
    }
  }
  return {
    circularKeys: violationKeys(circular),
    nonCircularErrors: violationKeys(nonCircularErrors),
  };
}

export function diffViolations(current = [], baseline = []) {
  const baselineList = Array.isArray(baseline) ? baseline : (baseline?.violations ?? []);
  const currentList = [...new Set(current)].sort();
  const normalizedBaseline = [...new Set(baselineList)].sort();

  const currentSet = new Set(currentList);
  const baselineSet = new Set(normalizedBaseline);

  return {
    added: currentList.filter((key) => !baselineSet.has(key)),
    removed: normalizedBaseline.filter((key) => !currentSet.has(key)),
  };
}

export function checkModuleScope(totalCruised, minModules = MIN_MODULES) {
  if (totalCruised < minModules) {
    return {
      ok: false,
      code: 2,
      totalCruised,
      minModules,
      message: `[import-cycle-gate] dependency-cruiser only saw ${totalCruised} modules (expected >= ${minModules}); refusing to report a clean result`,
    };
  }
  return {
    ok: true,
    code: 0,
    totalCruised,
    minModules,
    message: `[import-cycle-gate] cruised ${totalCruised} modules (min ${minModules})`,
  };
}

export function resolveTargets(rootDir, explicitTargets) {
  if (Array.isArray(explicitTargets) && explicitTargets.length > 0) {
    return explicitTargets;
  }
  const existing = DEFAULT_TARGETS.filter((dir) => existsSync(path.join(rootDir, dir)));
  return existing.length > 0 ? existing : ['.'];
}

function resolveDefaultConfig(rootDir) {
  const rootConfig = path.join(rootDir, '.dependency-cruiser.cjs');
  if (existsSync(rootConfig)) {
    return rootConfig;
  }
  return path.join(REPO_ROOT, '.dependency-cruiser.cjs');
}

const EXPECTED_UNRESOLVED_EXTERNALS = {
  'apps/nsh/src/lib/diagram.ts': new Set(['pele']),
  'apps/nsh/src/lib/message-attachments.ts': new Set(['acorn']),
  'apps/nsh/src/lib/reply-ui/element.ts': new Set(['acorn']),
  'apps/nsh/src/lib/reply-ui/evaluate.ts': new Set(['acorn']),
  'apps/nsh/src/lib/reply-ui/parse.ts': new Set(['acorn', 'acorn-jsx']),
  'apps/web/src/board/artifact/viewers/whiteboard-canvas.tsx': new Set([
    '@excalidraw/excalidraw/index.css',
    '@excalidraw/excalidraw/types',
  ]),
  'packages/oar-probes/src/backend-probe.mjs': new Set(['@cpajs/cpa/server']),
  'packages/oar-probes/src/ui-browser.jsx': new Set(['ghostty-web']),
  'scripts/ops/deploy/restore-drill-sql.mts': new Set(['better-sqlite3']),
};

const NSH_RUNTIME_MODULES = new Set([
  'nsh',
  'nsh/base',
  'nsh/desktop',
  'cairn/native',
  'nsh-extra',
  'nsh/test',
  'nsh/updater',
  'websocket',
]);

function isExpectedExternal(source, specifier) {
  if (EXPECTED_UNRESOLVED_EXTERNALS[source]?.has(specifier)) return true;
  return source.startsWith('apps/nsh/') && NSH_RUNTIME_MODULES.has(specifier);
}

export function unresolvedResolutionBlindSpots(report) {
  const blindSpots = [];
  for (const module of report.modules ?? []) {
    const source = toPosixPath(module.source ?? '');
    for (const dependency of module.dependencies ?? []) {
      if (!dependency.couldNotResolve) continue;
      const specifier = dependency.module ?? dependency.resolved ?? '';
      if (isExpectedExternal(source, specifier)) continue;
      blindSpots.push(`${source} -> ${specifier}`);
    }
  }
  return [...new Set(blindSpots)].sort();
}

function parseCruiseOutput(output) {
  const parsed = typeof output === 'string' ? JSON.parse(output) : output;
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.modules)) {
    throw new Error('[import-cycle-gate] dependency-cruiser returned no module report');
  }
  return parsed;
}

export async function cruise({ root = REPO_ROOT, configPath, targets } = {}) {
  const rawRoot = path.resolve(root);
  const resolvedRoot = existsSync(rawRoot) ? realpathSync(rawRoot) : rawRoot;
  const resolvedConfig = configPath ? path.resolve(configPath) : resolveDefaultConfig(resolvedRoot);
  const resolvedTargets = resolveTargets(resolvedRoot, targets);
  const cruiseOptions = await extractDepcruiseOptions(resolvedConfig);
  const result = await cruiseDependencyGraph(
    resolvedTargets,
    {
      ...cruiseOptions,
      baseDir: resolvedRoot,
      outputType: 'json',
    },
    {
      alias: {
        '@': path.resolve(resolvedRoot, 'apps/web/src'),
        '@fixtures': path.resolve(resolvedRoot, 'apps/web/fixtures'),
        cn$: path.resolve(resolvedRoot, 'apps/web/src/lib/cn.ts'),
      },
    },
  );
  return parseCruiseOutput(result.output);
}

function parseCliArgs(argv) {
  const opts = {
    root: REPO_ROOT,
    baseline: undefined,
    configPath: undefined,
    targets: undefined,
    minModules: undefined,
    updateBaseline: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const readNext = () => {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      return next;
    };

    if (arg === '--update-baseline') {
      opts.updateBaseline = true;
    } else if (arg === '--root') {
      opts.root = path.resolve(readNext());
    } else if (arg.startsWith('--root=')) {
      opts.root = path.resolve(arg.slice('--root='.length));
    } else if (arg === '--baseline') {
      opts.baseline = path.resolve(readNext());
    } else if (arg.startsWith('--baseline=')) {
      opts.baseline = path.resolve(arg.slice('--baseline='.length));
    } else if (arg === '--config') {
      opts.configPath = path.resolve(readNext());
    } else if (arg.startsWith('--config=')) {
      opts.configPath = path.resolve(arg.slice('--config='.length));
    } else if (arg === '--targets') {
      opts.targets = readNext()
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
    } else if (arg.startsWith('--targets=')) {
      opts.targets = arg
        .slice('--targets='.length)
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
    } else if (arg === '--min-modules') {
      opts.minModules = readNext();
    } else if (arg.startsWith('--min-modules=')) {
      opts.minModules = arg.slice('--min-modules='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const baselinePath =
    opts.baseline ?? path.join(REPO_ROOT, 'scripts', 'gates', 'import-cycle-baseline.json');
  const minModules = parseMinInt(
    opts.minModules ?? process.env.IMPORT_CYCLE_MIN_MODULES,
    MIN_MODULES,
  );

  return {
    root: opts.root,
    baselinePath,
    configPath: opts.configPath,
    targets: opts.targets,
    minModules,
    updateBaseline: opts.updateBaseline,
  };
}

function readBaseline(baselinePath) {
  if (!existsSync(baselinePath)) {
    return [];
  }
  const parsed = JSON.parse(readFileSync(baselinePath, 'utf8'));
  return Array.isArray(parsed?.violations) ? parsed.violations : [];
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  const report = await cruise({
    root: cli.root,
    configPath: cli.configPath,
    targets: cli.targets,
  });

  const cruised = report.summary?.totalCruised ?? 0;
  const scope = checkModuleScope(cruised, cli.minModules);
  if (!scope.ok) {
    console.error(scope.message);
    process.exit(scope.code);
  }
  console.log(scope.message);

  const resolutionBlindSpots = unresolvedResolutionBlindSpots(report);
  if (resolutionBlindSpots.length > 0) {
    console.error(
      `[import-cycle-gate] ${resolutionBlindSpots.length} unresolved dependenc${resolutionBlindSpots.length === 1 ? 'y' : 'ies'} outside the explicit external allowlist:`,
    );
    for (const blindSpot of resolutionBlindSpots) {
      console.error(`  + ${blindSpot}`);
    }
    process.exit(2);
  }

  const { circularKeys: current, nonCircularErrors } = partitionViolations(
    report.summary?.violations ?? [],
  );

  if (nonCircularErrors.length > 0) {
    console.error(
      `[import-cycle-gate] ${nonCircularErrors.length} forbidden import violation(s) detected:`,
    );
    for (const errKey of nonCircularErrors) {
      console.error(`  + ${errKey}`);
    }
    if (cli.updateBaseline) {
      console.error(
        '[import-cycle-gate] non-circular error rules cannot be suppressed via import-cycle-baseline.json',
      );
      process.exit(1);
    }
  }

  if (cli.updateBaseline) {
    mkdirSync(path.dirname(cli.baselinePath), { recursive: true });
    writeFileSync(
      cli.baselinePath,
      `${JSON.stringify({ violations: current }, null, 2)}\n`,
      'utf8',
    );
    console.log(
      `[import-cycle-gate] wrote ${current.length} circular violation(s) to ${cli.baselinePath}`,
    );
    process.exit(0);
  }

  const baseline = readBaseline(cli.baselinePath);
  const { added, removed } = diffViolations(current, baseline);

  if (added.length > 0) {
    console.error(`[import-cycle-gate] ${added.length} new import cycle(s) introduced:`);
    for (const cycleKey of added) {
      console.error(`  + ${cycleKey}`);
    }
  }

  if (added.length > 0 || nonCircularErrors.length > 0) {
    process.exit(1);
  }

  const removedNote =
    removed.length > 0
      ? ` (${removed.length} baseline cycle(s) resolved; consider --update-baseline)`
      : '';
  console.log(`[import-cycle-gate] ok: no new import cycles${removedNote}`);
}

function isExecutedDirectly(metaUrl) {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  const resolvedEntry = path.resolve(entry);
  if (!existsSync(resolvedEntry)) {
    return false;
  }
  return realpathSync(resolvedEntry) === realpathSync(fileURLToPath(metaUrl));
}

if (isExecutedDirectly(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 2;
  });
}
