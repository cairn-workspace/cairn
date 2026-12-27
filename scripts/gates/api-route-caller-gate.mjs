import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const LIST_FILE = 'scripts/gates/api-route-callers.json';
const ROUTES_DIR = 'apps/server/src/routes';
const CALLER_DIRS = ['apps', 'packages', 'infra', 'scripts', 'eval', 'integration'];
const SKIPPED_FILES = new Set(['packages/shared/src/protocol/rest.ts']);
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', 'target', 'test', 'drizzle']);
const SOURCE_RE = /\.(?:[cm]?[jt]sx?|rs|swift|sh)$/;
const ROUTE_RE = /\.(get|post|put|patch|delete)\(\s*['"`](\/api\/[^'"`]+)['"`]/g;

export function routesIn(source) {
  return [...source.matchAll(ROUTE_RE)].map(
    ([, method, path]) => `${method.toUpperCase()} ${path}`,
  );
}

export function pathsIn(source) {
  const paths = [];
  const readString = (start) => {
    const quote = source[start];
    let text = '';
    let i = start + 1;
    while (i < source.length && source[i] !== quote) {
      if (source[i] === '\\') {
        i += 2;
      } else if (quote === '`' && source.startsWith('${', i)) {
        i = skipExpression(i + 2);
        text += '*';
      } else if (quote !== '`' && source[i] === '\n') {
        return i;
      } else {
        text += source[i];
        i += 1;
      }
    }
    if (text.includes('/')) paths.push(text);
    return i + 1;
  };
  const skipExpression = (start) => {
    let depth = 1;
    let i = start;
    while (i < source.length && depth > 0) {
      if ('\'"`'.includes(source[i])) {
        i = readString(i);
        continue;
      }
      if (source[i] === '{') depth += 1;
      if (source[i] === '}') depth -= 1;
      i += 1;
    }
    return i;
  };
  let i = 0;
  while (i < source.length) {
    if (source.startsWith('//', i)) {
      const end = source.indexOf('\n', i);
      i = end < 0 ? source.length : end;
    } else if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? source.length : end + 2;
    } else if ('\'"`'.includes(source[i])) i = readString(i);
    else i += 1;
  }
  return paths;
}

const segmentsOf = (path) =>
  path
    .split('?')[0]
    .split('/')
    .filter((part) => part !== '');
const isOpen = (part) => part.startsWith(':') || part.includes('*');

export function reaches(path, route) {
  const wanted = segmentsOf(route.split(' ')[1]);
  const from = path.indexOf('/api/');
  const given = segmentsOf(from < 0 ? path : path.slice(from));
  const same = (a, b) => a === b || isOpen(a) || (isOpen(b) && b.replaceAll('*', '') === '');
  if (from >= 0) {
    return (
      given.length === wanted.length &&
      wanted.every((part, i) =>
        same(
          part,
          given[i].replace(/\*$/, (m) => (given[i] === m ? m : '')),
        ),
      )
    );
  }
  if (!path.startsWith('*/') && !path.startsWith('/')) return false;
  const tail = path.startsWith('*/') ? given.slice(1) : given;
  if (tail.length === 0 || tail.length >= wanted.length || tail.every(isOpen)) return false;
  const end = wanted.slice(-tail.length);
  return end.every((part, i) => (part.startsWith(':') ? isOpen(tail[i]) : part === tail[i]));
}

function filesIn(root, dir, out = []) {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name) && !entry.name.startsWith('.')) filesIn(root, path, out);
    } else if (SOURCE_RE.test(entry.name) && !entry.name.includes('.test.')) out.push(path);
  }
  return out;
}

export function routesWithoutCaller(root = ROOT) {
  const routes = new Set();
  const paths = new Set();
  for (const file of CALLER_DIRS.flatMap((dir) => filesIn(root, dir))) {
    if (SKIPPED_FILES.has(file) || file === relative(ROOT, fileURLToPath(import.meta.url)))
      continue;
    const source = readFileSync(join(root, file), 'utf8');
    if (file.startsWith(`${ROUTES_DIR}/`)) for (const route of routesIn(source)) routes.add(route);
    const onServer = file.startsWith('apps/server/src/');
    for (const path of pathsIn(source)) if (!onServer || path.includes('*')) paths.add(path);
  }
  const known = [...paths];
  return {
    total: routes.size,
    unused: [...routes].filter((route) => !known.some((path) => reaches(path, route))).sort(),
  };
}

export function compare(unused, list) {
  const errors = [];
  for (const [route, reason] of Object.entries(list.kept)) {
    if (!reason) errors.push(`say why it stays: ${route}`);
    if (!unused.includes(route)) errors.push(`take it off "kept": ${route}`);
  }
  for (const route of list.unused)
    if (!unused.includes(route))
      errors.push(`gone or called again, take it off "unused": ${route}`);
  for (const route of unused)
    if (!list.unused.includes(route) && !(route in list.kept))
      errors.push(`nothing calls this route: ${route}`);
  return errors;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const listPath = join(ROOT, LIST_FILE);
  const list = JSON.parse(readFileSync(listPath, 'utf8'));
  const { total, unused } = routesWithoutCaller();
  if (process.argv.includes('--prune')) {
    list.unused = list.unused.filter((route) => unused.includes(route));
    writeFileSync(listPath, `${JSON.stringify(list, null, 2)}\n`);
  }
  const errors = compare(unused, list);
  console.log(`[api-route-caller-gate] routes=${total} withoutCaller=${unused.length}`);
  for (const error of errors) console.error(`FAIL: ${error}`);
  if (errors.length > 0) {
    console.error(
      `Removed the last caller? Delete the route, the code behind it, its tests and its docs in the same change. Called from outside this repository, or its caller comes next? Add it to "kept" in ${LIST_FILE} with the reason. Removed a route on the list? Run this script with --prune.`,
    );
    console.error(
      'See docs/ops/verification-3-layer.md; re-run `node scripts/gates/api-route-caller-gate.mjs --prune`.',
    );
    process.exit(1);
  }
}
