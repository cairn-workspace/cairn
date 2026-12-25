#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'oxc-parser';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const DEFAULT_MANIFEST_REL = 'scripts/ops/quality/oar-coverage-manifest.json';
const DRIFT_LABEL = 'auto:oar-drift';
const SOURCE_EXT = /\.(?:[cm]?[jt]sx?)$/;
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  'test',
  'tests',
  'e2e',
  '.git',
  '.vite',
  '.turbo',
]);

const TYPE_ONLY_NODE_TYPES = new Set([
  'TSTypeAnnotation',
  'TSTypeReference',
  'TSTypeQuery',
  'TSInterfaceDeclaration',
  'TSTypeAliasDeclaration',
  'TSTypeParameterDeclaration',
  'TSTypeParameterInstantiation',
  'TSQualifiedName',
  'TSTypeLiteral',
  'TSFunctionType',
  'TSUnionType',
  'TSIntersectionType',
  'TSIndexedAccessType',
  'TSTypeOperator',
  'TSMappedType',
  'TSConditionalType',
  'TSInferType',
  'TSImportType',
]);

function resolveOarPackageDir(rootDir) {
  const candidates = [];
  try {
    const req = createRequire(join(rootDir, 'package.json'));
    candidates.push(dirname(req.resolve('@botiverse/oar/package.json')));
  } catch {}
  candidates.push(
    join(rootDir, 'node_modules', '@botiverse', 'oar'),
    join(rootDir, 'node_modules', '.pnpm', 'node_modules', '@botiverse', 'oar'),
    join(DEFAULT_ROOT, 'node_modules', '@botiverse', 'oar'),
    join(DEFAULT_ROOT, 'node_modules', '.pnpm', 'node_modules', '@botiverse', 'oar'),
  );
  for (const dir of candidates) {
    if (existsSync(join(dir, 'package.json')) && existsSync(join(dir, 'dist', 'index.d.ts'))) {
      return dir;
    }
  }
  throw new Error(`Could not locate installed @botiverse/oar package from ${rootDir}`);
}

function parseDtsExports(filePath) {
  const source = readFileSync(filePath, 'utf8');
  const parsed = parseSync(filePath, source);
  const exports = new Set();
  for (const stmt of parsed.program.body) {
    if (stmt.type !== 'ExportNamedDeclaration') continue;
    if (stmt.exportKind === 'type') continue;
    if (stmt.declaration) {
      const decl = stmt.declaration;
      if (decl.type === 'VariableDeclaration') {
        for (const item of decl.declarations) {
          if (item.id?.type === 'Identifier') exports.add(item.id.name);
        }
      } else if (
        (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') &&
        decl.id?.name
      ) {
        exports.add(decl.id.name);
      }
    }
    for (const spec of stmt.specifiers ?? []) {
      if (spec.exportKind === 'type') continue;
      const name = spec.exported?.name ?? spec.exported?.value;
      if (typeof name === 'string' && name.length > 0) exports.add(name);
    }
  }
  return [...exports].sort((a, b) => a.localeCompare(b));
}

const REPORTED_TYPES = [
  ['list-models', ['ModelEntry']],
  ['inventory', ['SkillEntry', 'CommandEntry', 'McpServerEntry', 'ToolEntry']],
  ['account-usage', ['AccountUsageWindow', 'AccountLimitReset', 'AccountLimitResets']],
  ['login', ['LoginAccount']],
  ['failure', ['FailedTurn']],
  ['runtime', ['SessionCapabilityDeclaration']],
];

const READ_ROOTS = [
  'packages/oar-runtime/src/',
  'apps/daemon/src/',
  'apps/server/src/routes/oar-streams/',
  'apps/server/src/services/oar/',
  'apps/server/src/services/coordinator/oar-',
];

function propertyNames(node, names = new Set()) {
  if (!node || typeof node !== 'object') return names;
  if (Array.isArray(node)) {
    for (const item of node) propertyNames(item, names);
    return names;
  }
  if (node.type === 'TSMethodSignature' || node.type === 'TSPropertySignature') {
    const name = node.key?.type === 'Identifier' ? node.key.name : node.key?.value;
    if (typeof name === 'string') names.add(name);
    return names;
  }
  for (const value of Object.values(node)) {
    if (value && typeof value === 'object') propertyNames(value, names);
  }
  return names;
}

function parseReportedFields(filePath, typeNames) {
  const parsed = parseSync(filePath, readFileSync(filePath, 'utf8'));
  const found = new Map();
  for (const stmt of parsed.program.body) {
    const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : null;
    if (!typeNames.includes(decl?.id?.name)) continue;
    found.set(decl.id.name, propertyNames(decl.body ?? decl.typeAnnotation));
  }
  const missing = typeNames.filter((name) => !found.get(name)?.size);
  if (missing.length > 0) throw new Error(`OAR no longer declares ${missing.join(', ')}`);
  return [...found].flatMap(([type, names]) => [...names].map((name) => ({ type, name })));
}

function parseInterfaceMembers(filePath, interfaceNames) {
  const source = readFileSync(filePath, 'utf8');
  const parsed = parseSync(filePath, source);
  const members = new Set();
  const wanted = new Set(interfaceNames);
  for (const stmt of parsed.program.body) {
    const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt;
    if (decl?.type !== 'TSInterfaceDeclaration') continue;
    if (!wanted.has(decl.id?.name)) continue;
    for (const member of decl.body?.body ?? []) {
      if (member.type !== 'TSMethodSignature' && member.type !== 'TSPropertySignature') continue;
      const key = member.key;
      const name = key?.type === 'Identifier' ? key.name : key?.value;
      if (typeof name === 'string' && name.length > 0) members.add(name);
    }
  }
  return [...members].sort((a, b) => a.localeCompare(b));
}

function isRuntimeSymbol(name) {
  return (
    name === 'defaultRuntimes' ||
    name === 'RuntimeRegistry' ||
    name === 'createRuntimeRegistry' ||
    /Runtime$/.test(name)
  );
}

export function extractOarUniverse(rootDir = DEFAULT_ROOT) {
  const oarDir = resolveOarPackageDir(rootDir);
  const pkg = JSON.parse(readFileSync(join(oarDir, 'package.json'), 'utf8'));
  const installedVersion = String(pkg.version);

  const observeFns = parseDtsExports(join(oarDir, 'dist', 'observe', 'index.d.ts'));
  const observeSet = new Set(observeFns);

  const rootAndSubpathExports = new Set([
    ...parseDtsExports(join(oarDir, 'dist', 'index.d.ts')),
    ...parseDtsExports(join(oarDir, 'dist', 'mcp', 'index.d.ts')),
    ...parseDtsExports(join(oarDir, 'dist', 'brands.d.ts')),
    ...parseDtsExports(join(oarDir, 'dist', 'suggested-versions.d.ts')),
    ...parseDtsExports(join(oarDir, 'dist', 'community', 'index.d.ts')),
  ]);

  const runtimes = [];
  const rootExports = [];
  for (const name of [...rootAndSubpathExports].sort((a, b) => a.localeCompare(b))) {
    if (observeSet.has(name)) continue;
    if (isRuntimeSymbol(name)) runtimes.push(name);
    else rootExports.push(name);
  }

  const sessionMethods = parseInterfaceMembers(join(oarDir, 'dist', 'contracts', 'session.d.ts'), [
    'Session',
    'AdapterSession',
  ]);
  const sessionOptions = parseInterfaceMembers(
    join(oarDir, 'dist', 'contracts', 'session-options.d.ts'),
    ['SessionOptions'],
  );

  const universe = [];
  for (const name of rootExports)
    universe.push({ key: `root-export:${name}`, category: 'root-export', name });
  for (const name of runtimes) universe.push({ key: `runtime:${name}`, category: 'runtime', name });
  for (const name of sessionMethods) {
    universe.push({ key: `session-method:${name}`, category: 'session-method', name });
  }
  for (const name of sessionOptions) {
    universe.push({ key: `session-option:${name}`, category: 'session-option', name });
  }
  for (const name of observeFns)
    universe.push({ key: `observe-fn:${name}`, category: 'observe-fn', name });

  const contracts = join(oarDir, 'dist', 'contracts');
  const runtimeMembers = [
    ...parseInterfaceMembers(join(contracts, 'runtime.d.ts'), ['Runtime']),
    ...parseInterfaceMembers(join(contracts, 'inventory.d.ts'), ['RuntimeInventories']),
  ];
  for (const name of runtimeMembers) {
    universe.push({ key: `runtime-member:${name}`, category: 'runtime-member', name });
  }
  for (const [file, types] of REPORTED_TYPES) {
    for (const { type, name } of parseReportedFields(join(contracts, `${file}.d.ts`), types)) {
      universe.push({ key: `reported:${type}.${name}`, category: 'reported', name });
    }
  }

  return { installedVersion, oarDir, universe };
}

function collectProductionSourceFiles(rootDir) {
  const files = [];
  const roots = ['apps', 'packages'];
  for (const top of roots) {
    const topDir = join(rootDir, top);
    if (!existsSync(topDir)) continue;
    for (const pkgEntry of readdirSync(topDir, { withFileTypes: true })) {
      if (!pkgEntry.isDirectory()) continue;
      const srcDir = join(topDir, pkgEntry.name, 'src');
      if (!existsSync(srcDir)) continue;
      const walk = (dir) => {
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch (err) {
          if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return;
          throw err;
        }
        for (const entry of entries) {
          if (SKIP_DIRS.has(entry.name)) continue;
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
          } else if (
            SOURCE_EXT.test(entry.name) &&
            !entry.name.includes('.test.') &&
            !entry.name.includes('.spec.') &&
            !entry.name.endsWith('.d.ts') &&
            !entry.name.startsWith('zz-knip-gate-orphan-')
          ) {
            files.push(full);
          }
        }
      };
      walk(srcDir);
    }
  }
  return files.sort((a, b) => a.localeCompare(b));
}

function isOarImportSource(source, relPath) {
  if (source === '@botiverse/oar' || source.startsWith('@botiverse/oar/')) return true;
  if (source === '@cairn/oar-runtime' || source.startsWith('@cairn/oar-runtime/')) return true;
  if (relPath.startsWith('packages/oar-runtime/src/') && source.startsWith('.')) return true;
  return false;
}

function walkRuntimeAst(node, parent, parentKey, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkRuntimeAst(item, parent, parentKey, visit);
    return;
  }
  if (typeof node.type !== 'string') return;
  if (TYPE_ONLY_NODE_TYPES.has(node.type)) return;
  if (node.type === 'ImportDeclaration') return;
  if (node.type === 'ExportNamedDeclaration') {
    if (node.exportKind === 'type') return;
    if (node.declaration) {
      walkRuntimeAst(node.declaration, node, 'declaration', visit);
    }
    return;
  }
  if (node.type === 'ExportAllDeclaration') return;

  visit(node, parent, parentKey);

  for (const [key, value] of Object.entries(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
    if (
      (node.type === 'TSAsExpression' || node.type === 'TSSatisfiesExpression') &&
      key === 'typeAnnotation'
    ) {
      continue;
    }
    if (value && typeof value === 'object') {
      walkRuntimeAst(value, node, key, visit);
    }
  }
}

export function scanCairnOarUsage(rootDir, universe) {
  const symbolByName = new Map();
  const sessionMethodSet = new Set();
  const sessionOptionSet = new Set();
  const readKeys = new Map();
  const counts = new Map();
  const sites = new Map();

  for (const item of universe) {
    counts.set(item.key, 0);
    sites.set(item.key, []);
    if (
      item.category === 'root-export' ||
      item.category === 'runtime' ||
      item.category === 'observe-fn'
    ) {
      symbolByName.set(item.name, item.key);
    } else if (item.category === 'session-method') {
      sessionMethodSet.add(item.name);
    } else if (item.category === 'session-option') {
      sessionOptionSet.add(item.name);
    } else {
      readKeys.set(item.name, [...(readKeys.get(item.name) ?? []), item.key]);
    }
  }

  const recordHit = (key, relPath) => {
    counts.set(key, (counts.get(key) ?? 0) + 1);
    const list = sites.get(key);
    if (list && list.length < 5 && !list.includes(relPath)) list.push(relPath);
  };

  const files = collectProductionSourceFiles(rootDir);
  for (const filePath of files) {
    const relPath = relative(rootDir, filePath).replace(/\\/g, '/');
    let source;
    try {
      source = readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') continue;
      throw err;
    }
    const parsed = parseSync(filePath, source);

    const localToKey = new Map();
    const namespaceAliases = new Set();
    for (const stmt of parsed.program.body) {
      if (stmt.type !== 'ImportDeclaration') continue;
      if (stmt.importKind === 'type') continue;
      const src = stmt.source?.value;
      if (typeof src !== 'string' || !isOarImportSource(src, relPath)) continue;
      for (const spec of stmt.specifiers ?? []) {
        if (spec.type === 'ImportSpecifier') {
          if (spec.importKind === 'type') continue;
          const importedName = spec.imported?.name ?? spec.imported?.value;
          const localName = spec.local?.name;
          if (typeof importedName === 'string' && typeof localName === 'string') {
            const key = symbolByName.get(importedName);
            if (key) localToKey.set(localName, key);
          }
        } else if (spec.type === 'ImportNamespaceSpecifier' && spec.local?.name) {
          namespaceAliases.add(spec.local.name);
        }
      }
    }

    const isSessionOptionFile =
      relPath.startsWith('packages/oar-runtime/src/') ||
      relPath.startsWith('apps/daemon/src/runtime/oar/') ||
      relPath.startsWith('apps/server/src/services/oar/') ||
      relPath.startsWith('apps/server/src/services/coordinator/oar-');

    const readsOar = READ_ROOTS.some((root) => relPath.startsWith(root));
    const recordRead = (name) => {
      for (const key of readKeys.get(name) ?? []) recordHit(key, relPath);
    };

    walkRuntimeAst(parsed.program, null, null, (node, parent, parentKey) => {
      if (readsOar) {
        const written = parent?.type === 'AssignmentExpression' && parentKey === 'left';
        if (node.type === 'MemberExpression' && !node.computed && !written) {
          recordRead(node.property?.name);
        } else if (node.type === 'ObjectPattern') {
          for (const property of node.properties) recordRead(property.key?.name);
        }
      }

      if (node.type === 'Identifier') {
        const key = localToKey.get(node.name);
        if (key) {
          const isPropertyName =
            (parent?.type === 'MemberExpression' && parentKey === 'property' && !parent.computed) ||
            (parent?.type === 'Property' &&
              parentKey === 'key' &&
              !parent.computed &&
              !parent.shorthand) ||
            (parent?.type === 'MethodDefinition' && parentKey === 'key' && !parent.computed);
          if (!isPropertyName) {
            recordHit(key, relPath);
          }
        }
      }

      if (
        node.type === 'MemberExpression' &&
        !node.computed &&
        node.property?.type === 'Identifier'
      ) {
        const prop = node.property.name;
        if (node.object?.type === 'Identifier' && namespaceAliases.has(node.object.name)) {
          const key = symbolByName.get(prop);
          if (key) recordHit(key, relPath);
        }
        if (sessionMethodSet.has(prop) && isSessionOptionFile) {
          recordHit(`session-method:${prop}`, relPath);
        }
        if (sessionOptionSet.has(prop) && isSessionOptionFile) {
          recordHit(`session-option:${prop}`, relPath);
        }
      }

      if (
        node.type === 'Property' &&
        !node.computed &&
        node.key?.type === 'Identifier' &&
        isSessionOptionFile
      ) {
        const prop = node.key.name;
        if (sessionOptionSet.has(prop)) {
          recordHit(`session-option:${prop}`, relPath);
        }
      }
    });
  }

  return { counts, sites, scannedFileCount: files.length };
}

export async function fetchLatestNpmVersion(pkgName = '@botiverse/oar') {
  const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkgName)}/latest`, {
    headers: { accept: 'application/json' },
  });
  if (!res.ok) {
    throw new Error(`npm registry returned HTTP ${res.status} for ${pkgName}`);
  }
  const data = await res.json();
  if (typeof data?.version !== 'string' || data.version.trim() === '') {
    throw new Error(`npm registry payload missing version for ${pkgName}`);
  }
  return data.version.trim();
}

export function auditOarCoverage({
  rootDir = DEFAULT_ROOT,
  manifestPath = join(rootDir, DEFAULT_MANIFEST_REL),
  latestVersion = null,
}) {
  const { installedVersion, universe } = extractOarUniverse(rootDir);
  const { counts, sites, scannedFileCount } = scanCairnOarUsage(rootDir, universe);

  const manifest = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, 'utf8'))
    : { schemaVersion: 1, package: '@botiverse/oar', installedVersion, entries: {} };
  const entries = manifest.entries ?? {};
  const universeKeys = new Set(universe.map((item) => item.key));

  const unclassified = [];
  const zeroCalls = [];
  const invalidExemptions = [];
  const stale = [];
  const readThoughExempt = [];
  const used = [];
  const exempt = [];

  for (const item of universe) {
    const entry = entries[item.key];
    const callCount = counts.get(item.key) ?? 0;
    const sampleSites = sites.get(item.key) ?? [];
    if (!entry) {
      unclassified.push({ key: item.key, callCount, sites: sampleSites });
      continue;
    }
    if (entry.status === 'used') {
      used.push({ key: item.key, callCount, sites: sampleSites });
      if (callCount <= 0) {
        zeroCalls.push({ key: item.key, callCount });
      }
    } else if (entry.status === 'exempt') {
      exempt.push({ key: item.key, reason: entry.reason ?? '', callCount });
      if (typeof entry.reason !== 'string' || entry.reason.trim().length < 8) {
        invalidExemptions.push({ key: item.key, reason: entry.reason ?? '' });
      }
      if (callCount > 0 && (item.category === 'runtime-member' || item.category === 'reported')) {
        readThoughExempt.push({ key: item.key, callCount, sites: sampleSites });
      }
    } else {
      unclassified.push({ key: item.key, callCount, sites: sampleSites });
    }
  }

  for (const key of Object.keys(entries)) {
    if (!universeKeys.has(key)) {
      stale.push(key);
    }
  }

  const manifestVersionMismatch =
    typeof manifest.installedVersion === 'string' && manifest.installedVersion !== installedVersion;
  const npmVersionDrift =
    typeof latestVersion === 'string' &&
    latestVersion.length > 0 &&
    latestVersion !== installedVersion;

  const ok =
    unclassified.length === 0 &&
    zeroCalls.length === 0 &&
    invalidExemptions.length === 0 &&
    readThoughExempt.length === 0 &&
    stale.length === 0 &&
    !manifestVersionMismatch &&
    !npmVersionDrift;

  return {
    ok,
    package: '@botiverse/oar',
    installedVersion,
    manifestVersion: manifest.installedVersion ?? null,
    latestVersion,
    manifestVersionMismatch,
    npmVersionDrift,
    scannedFileCount,
    totals: {
      universe: universe.length,
      used: used.length,
      exempt: exempt.length,
      unclassified: unclassified.length,
      zeroCalls: zeroCalls.length,
      invalidExemptions: invalidExemptions.length,
      readThoughExempt: readThoughExempt.length,
      stale: stale.length,
    },
    unclassified,
    zeroCalls,
    invalidExemptions,
    readThoughExempt,
    stale,
    used,
    exempt,
  };
}

export function buildDriftIssueBody(report) {
  const lines = [
    `## @botiverse/oar Drift Audit`,
    '',
    `- Installed version: \`${report.installedVersion}\``,
    `- Manifest version: \`${report.manifestVersion ?? 'missing'}\``,
    ...(report.latestVersion ? [`- Latest npm version: \`${report.latestVersion}\``] : []),
    `- Universe symbols (\`U\`): **${report.totals.universe}** (used: **${report.totals.used}**, exempt: **${report.totals.exempt}**)`,
    '',
  ];

  if (report.npmVersionDrift) {
    lines.push(
      `### npm Version Drift`,
      `- Installed \`@botiverse/oar@${report.installedVersion}\` lags behind npm latest \`${report.latestVersion}\`.`,
      '',
    );
  }
  if (report.manifestVersionMismatch) {
    lines.push(
      `### Manifest Version Mismatch`,
      `- \`scripts/ops/quality/oar-coverage-manifest.json\` records \`${report.manifestVersion}\` but installed is \`${report.installedVersion}\`.`,
      '',
    );
  }
  if (report.unclassified.length > 0) {
    lines.push(`### Unclassified OAR Symbols (${report.unclassified.length})`);
    for (const item of report.unclassified.slice(0, 40)) {
      lines.push(`- \`${item.key}\` (runtime calls: ${item.callCount})`);
    }
    lines.push('');
  }
  if (report.zeroCalls.length > 0) {
    lines.push(`### Used Symbols With Zero Runtime Calls (${report.zeroCalls.length})`);
    for (const item of report.zeroCalls.slice(0, 40)) {
      lines.push(
        `- \`${item.key}\` (0 non-type runtime calls in \`apps/*/src\` & \`packages/*/src\`)`,
      );
    }
    lines.push('');
  }
  if (report.stale.length > 0) {
    lines.push(`### Stale Manifest Entries (${report.stale.length})`);
    for (const key of report.stale.slice(0, 40)) {
      lines.push(`- \`${key}\``);
    }
    lines.push('');
  }
  lines.push(
    '---',
    'Managed automatically by `scripts/ops/quality/oar-drift-audit.mjs` (one living deduplicated issue per repo; auto-closes when clean).',
  );
  return lines.join('\n');
}

export function planDriftIssueAction(report, openIssues) {
  const sorted = [...openIssues].sort((a, b) => a.number - b.number);
  if (report.ok) {
    if (sorted.length === 0) return { action: 'noop' };
    return {
      action: 'close',
      issueNumbers: sorted.map((issue) => issue.number),
      comment: `OAR drift audit is clean on \`@botiverse/oar@${report.installedVersion}\` (${report.totals.used}/${report.totals.universe} used, ${report.totals.exempt} exempt, 0 unclassified, 0 zero-call). Auto-closing.`,
    };
  }
  const title = report.npmVersionDrift
    ? `[OAR Drift] @botiverse/oar ${report.installedVersion} -> ${report.latestVersion} (${report.totals.unclassified} unclassified, ${report.totals.zeroCalls} zero-call)`
    : `[OAR Drift] @botiverse/oar@${report.installedVersion} coverage drift (${report.totals.unclassified} unclassified, ${report.totals.zeroCalls} zero-call, ${report.totals.stale} stale)`;
  const body = buildDriftIssueBody(report);
  if (sorted.length > 0) {
    return {
      action: 'edit',
      issueNumber: sorted[0].number,
      duplicateNumbers: sorted.slice(1).map((issue) => issue.number),
      title,
      body,
    };
  }
  return {
    action: 'create',
    label: DRIFT_LABEL,
    title,
    body,
  };
}

function syncDriftIssue(report, { repo, dryRun }) {
  const repoArgs = repo ? ['-R', repo] : [];
  const rawList = execFileSync(
    'gh',
    [
      'issue',
      'list',
      ...repoArgs,
      '--state',
      'open',
      '--label',
      DRIFT_LABEL,
      '--json',
      'number,title,url',
    ],
    { encoding: 'utf8' },
  );
  const openIssues = JSON.parse(rawList);
  const plan = planDriftIssueAction(report, openIssues);
  if (dryRun || plan.action === 'noop') return plan;

  if (plan.action === 'create') {
    try {
      execFileSync(
        'gh',
        [
          'label',
          'create',
          DRIFT_LABEL,
          ...repoArgs,
          '--color',
          'D93F0B',
          '--description',
          'Automated @botiverse/oar coverage & version drift',
        ],
        { stdio: 'ignore' },
      );
    } catch {}
    execFileSync(
      'gh',
      [
        'issue',
        'create',
        ...repoArgs,
        '--label',
        DRIFT_LABEL,
        '--title',
        plan.title,
        '--body',
        plan.body,
      ],
      { stdio: 'inherit' },
    );
  } else if (plan.action === 'edit') {
    execFileSync(
      'gh',
      [
        'issue',
        'edit',
        String(plan.issueNumber),
        ...repoArgs,
        '--title',
        plan.title,
        '--body',
        plan.body,
      ],
      { stdio: 'inherit' },
    );
    for (const dup of plan.duplicateNumbers) {
      execFileSync(
        'gh',
        [
          'issue',
          'close',
          String(dup),
          ...repoArgs,
          '--comment',
          `Deduplicated into #${plan.issueNumber}.`,
        ],
        { stdio: 'inherit' },
      );
    }
  } else if (plan.action === 'close') {
    for (const num of plan.issueNumbers) {
      execFileSync('gh', ['issue', 'close', String(num), ...repoArgs, '--comment', plan.comment], {
        stdio: 'inherit',
      });
    }
  }
  return plan;
}

function writeManifestFromScan(rootDir, manifestPath) {
  const { installedVersion, universe } = extractOarUniverse(rootDir);
  const { counts } = scanCairnOarUsage(rootDir, universe);
  const existing = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, 'utf8'))
    : { entries: {} };
  const prevEntries = existing.entries ?? {};
  const entries = {};
  for (const item of universe) {
    const callCount = counts.get(item.key) ?? 0;
    const prev = prevEntries[item.key];
    if (callCount > 0) {
      entries[item.key] = { status: 'used' };
    } else if (prev?.status === 'exempt' && typeof prev.reason === 'string' && prev.reason.trim()) {
      entries[item.key] = { status: 'exempt', reason: prev.reason.trim() };
    } else {
      entries[item.key] = {
        status: 'exempt',
        reason: 'Not required by Cairn current surface; tracked for future OAR adoption',
      };
    }
  }
  const output = {
    schemaVersion: 1,
    package: '@botiverse/oar',
    installedVersion,
    entries,
  };
  writeFileSync(manifestPath, `${JSON.stringify(output, null, 2)}\n`);
  return output;
}

function parseArgs(argv) {
  const opts = {
    rootDir: DEFAULT_ROOT,
    manifestPath: null,
    strict: false,
    json: false,
    checkNpm: false,
    latestVersion: null,
    syncIssue: false,
    dryRun: false,
    repo: null,
    writeManifest: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--strict') opts.strict = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--check-npm') opts.checkNpm = true;
    else if (arg === '--sync-issue') opts.syncIssue = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--write-manifest') opts.writeManifest = true;
    else if (arg === '--root') opts.rootDir = resolve(argv[++i]);
    else if (arg === '--manifest') opts.manifestPath = resolve(argv[++i]);
    else if (arg === '--latest-version') opts.latestVersion = argv[++i];
    else if (arg === '--repo') opts.repo = argv[++i];
  }
  opts.manifestPath ??= join(opts.rootDir, DEFAULT_MANIFEST_REL);
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.writeManifest) {
    const written = writeManifestFromScan(opts.rootDir, opts.manifestPath);
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, written: Object.keys(written.entries).length }));
    } else {
      console.log(
        `Wrote ${Object.keys(written.entries).length} entries for @botiverse/oar@${written.installedVersion} to ${opts.manifestPath}`,
      );
    }
    return;
  }

  let latestVersion = opts.latestVersion;
  if (opts.checkNpm && !latestVersion) {
    latestVersion = await fetchLatestNpmVersion('@botiverse/oar');
  }

  const report = auditOarCoverage({
    rootDir: opts.rootDir,
    manifestPath: opts.manifestPath,
    latestVersion,
  });

  let issuePlan = null;
  if (opts.syncIssue) {
    issuePlan = syncDriftIssue(report, { repo: opts.repo, dryRun: opts.dryRun });
  }

  if (opts.json) {
    console.log(JSON.stringify({ ...report, ...(issuePlan ? { issuePlan } : {}) }, null, 2));
  } else {
    console.log(
      `OAR Drift Audit (@botiverse/oar@${report.installedVersion}): ${report.ok ? 'PASS' : 'FAIL'} | U=${report.totals.universe} used=${report.totals.used} exempt=${report.totals.exempt} unclassified=${report.totals.unclassified} zeroCalls=${report.totals.zeroCalls} stale=${report.totals.stale}`,
    );
    if (report.npmVersionDrift) {
      console.error(
        `  npm drift: installed=${report.installedVersion} latest=${report.latestVersion}`,
      );
    }
    for (const item of report.unclassified) console.error(`  unclassified: ${item.key}`);
    for (const item of report.zeroCalls) console.error(`  zero-calls: ${item.key}`);
    for (const item of report.readThoughExempt) console.error(`  exempt but read: ${item.key}`);
    for (const key of report.stale) console.error(`  stale: ${key}`);
  }

  if (opts.strict && !report.ok) {
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
