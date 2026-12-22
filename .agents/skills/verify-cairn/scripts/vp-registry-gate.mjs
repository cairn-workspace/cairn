#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, join, relative, resolve, sep } from 'node:path';

const SKILL_DIR = fileURLToPath(new URL('..', import.meta.url));
const SCRIPTS_DIR = join(SKILL_DIR, 'scripts');
const FEATURES_DIR = join(SKILL_DIR, 'features');
const ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const COMMITTED = resolve(ROOT, 'docs', 'verify');

const TICKET_NAMED = new Set([
  'drive-1007-pages.mjs',
  'drive-1008-overlay-registry.mjs',
  'drive-1010-select.mjs',
  'drive-1035-zoom-fit.mjs',
  'drive-1050-claude-bin.mjs',
  'drive-1136-stale-sweep.mjs',
  'drive-1137-webhook-tracer.mjs',
  'drive-1170-skill-import.mjs',
  'drive-1185-import-rollback.mjs',
  'drive-1242-project-identity.mjs',
  'drive-1258-fail-links.mjs',
  'drive-1259-1260-binding.mjs',
  'drive-1259-mea-live.mjs',
  'drive-1262-ansi-error.mjs',
  'drive-1279-restart-combo.mts',
  'drive-1303-chief-unread.mjs',
  'drive-1308-thinking-delta.mjs',
  'drive-1313-empty-review.mjs',
  'drive-1400-chip-word.mjs',
  'drive-926-convergence.mts',
  'drive-943-board-sidebar.mjs',
  'drive-945-detail.mjs',
  'drive-949-overlays.mjs',
  'drive-953-sealed.mjs',
]);
const STATUSES = new Set(['current', 'stale', 'host-bound']);
const NEEDS = new Set([
  'stack',
  'fresh-stack',
  'own-stack',
  'daemon',
  'stub-llm',
  'real-llm',
  'github',
  'rewrites-evidence',
  'remote-host',
]);

const DRIVE_LINE = /vp\.mjs drive ([a-z0-9][\w-]*)(?: ([a-z0-9][\w-]*|<[^>\s]+>))?/g;
const COMMAND_SPAN = /vp\.mjs drive [^`\n]*/g;
const TICKET_NAME = /^drive-\d/;

const problems = [];
const problem = (subject, text) => problems.push(`${subject}: ${text}`);

const registry = JSON.parse(readFileSync(join(SKILL_DIR, 'vp-registry.json'), 'utf8'));
const features = registry.features ?? {};
const support = registry.support ?? {};
const cases = Object.entries(features).flatMap(([feature, entry]) =>
  Object.entries(entry.cases ?? {}).map(([name, c]) => ({ id: `${feature}/${name}`, feature, name, c })),
);
if (cases.length === 0) problems.push('vp-registry.json has no cases');

const caseScripts = new Set();
const realScriptsDir = realpathSync(SCRIPTS_DIR);
for (const { id, c } of cases) {
  const script = resolve(ROOT, c.script ?? '');
  if (!c.script || !existsSync(script)) problem(id, `script ${c.script} does not exist`);
  else {
    const realScript = realpathSync(script);
    if (realScript.startsWith(`${realScriptsDir}${sep}`)) caseScripts.add(realScript.slice(realScriptsDir.length + 1));
    else if (TICKET_NAME.test(basename(script))) {
      problem(id, `${relative(ROOT, script)} is named after a ticket (drive-<number>); name the script after the feature`);
    }
  }
  if (!STATUSES.has(c.status)) problem(id, `status ${c.status} is not current, stale or host-bound`);
  const needs = Array.isArray(c.needs) ? c.needs : [];
  if (!Array.isArray(c.needs)) problem(id, 'needs is not a list');
  for (const need of needs) if (!NEEDS.has(need)) problem(id, `unknown need ${need}`);
  const writes = c.evidence?.writes;
  if (writes !== undefined) {
    const path = resolve(ROOT, writes);
    const inside = path === COMMITTED || path.startsWith(`${COMMITTED}${sep}`);
    if (inside && !needs.includes('rewrites-evidence')) {
      problem(id, `writes ${writes} inside docs/verify but does not need rewrites-evidence`);
    }
  }
}

const files = execFileSync('git', ['ls-files', '-z', '--', '.'], { cwd: SCRIPTS_DIR, encoding: 'utf8' })
  .split('\0')
  .filter((name) => name !== '' && !name.includes('/') && existsSync(join(SCRIPTS_DIR, name)));
for (const name of Object.keys(support)) {
  if (!files.includes(name)) problem(`support ${name}`, 'no tracked file in scripts/');
}
for (const name of files) {
  if (!caseScripts.has(name) && !Object.hasOwn(support, name)) {
    problem(`scripts/${name}`, 'not registered in vp-registry.json (add it as a case of its feature, or under support)');
  }
  if (TICKET_NAME.test(name) && !TICKET_NAMED.has(name)) {
    problem(
      `scripts/${name}`,
      'named after a ticket (drive-<number>); register the case in vp-registry.json with a script named after the feature',
    );
  }
}

const maps = existsSync(FEATURES_DIR) ? readdirSync(FEATURES_DIR).filter((f) => f.endsWith('.md')) : [];
const named = new Map(maps.map((f) => [f, new Set()]));
for (const file of maps) {
  const text = readFileSync(join(FEATURES_DIR, file), 'utf8');
  for (const [line, feature, name] of text.matchAll(DRIVE_LINE)) {
    const entry = Object.hasOwn(features, feature) ? features[feature] : undefined;
    const caseNames = Object.keys(entry?.cases ?? {});
    if (entry === undefined || (name !== undefined && !name.startsWith('<') && !caseNames.includes(name))) {
      problem(`features/${file}`, `${line} names no registered case`);
    } else if (name === undefined && caseNames.length !== 1) {
      problem(`features/${file}`, `${line} names no case, and ${feature} has ${caseNames.length} cases (${caseNames.join(', ')})`);
    }
    named.get(file).add(feature);
  }
  for (const [span] of text.matchAll(COMMAND_SPAN)) {
    if (/(?:^| )--force(?: |$)/.test(span.trimEnd())) {
      problem(`features/${file}`, `${span.trimEnd()} bakes in --force; name the case and leave --force to the reader`);
    }
  }
}
for (const [feature, entry] of Object.entries(features)) {
  if (entry.recipe === null || entry.recipe === undefined) continue;
  const file = entry.recipe.replace(/^features\//, '');
  if (!existsSync(join(SKILL_DIR, entry.recipe))) problem(feature, `recipe ${entry.recipe} does not exist`);
  else if (!named.get(file)?.has(feature)) problem(`features/${file}`, `names no vp.mjs drive ${feature} line`);
}

for (const p of problems) console.log(`vp-registry-gate: ${p}`);
if (problems.length > 0) {
  console.log(`vp-registry-gate: ${problems.length} problem(s)`);
  process.exit(1);
}
console.log(`vp-registry-gate: OK (${files.length} scripts, ${cases.length} cases, ${maps.length} feature maps)`);
