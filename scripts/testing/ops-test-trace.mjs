import fs, { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const traceDir = process.env.CAIRN_OPS_TRACE_DIR;
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const entry = process.argv[1] ? relative(repoRoot, resolve(process.argv[1])) : '';

function record(target, directory) {
  if (typeof target !== 'string' && !(target instanceof URL)) return;
  const absolute = resolve(target instanceof URL ? fileURLToPath(target) : target);
  const rel = relative(repoRoot, absolute);
  if (rel === '' || rel.startsWith('..') || rel.startsWith(`.git${sep}`) || rel === '.git') return;
  if (rel.startsWith(`node_modules${sep}`) || rel.split(sep).includes('node_modules')) return;
  if (rel === 'scripts' || rel.startsWith(`scripts${sep}`)) return;
  appendFileSync(
    join(traceDir, `${process.pid}.jsonl`),
    `${JSON.stringify({ test: entry, path: rel.split(sep).join('/'), directory })}\n`,
  );
}

if (traceDir && entry.endsWith('.test.mjs')) {
  const wrap = (name, directory) => {
    const original = fs[name];
    fs[name] = (...args) => {
      record(args[0], directory);
      return original.apply(fs, args);
    };
  };
  for (const name of [
    'readFileSync',
    'statSync',
    'lstatSync',
    'existsSync',
    'openSync',
    'createReadStream',
  ])
    wrap(name, false);
  for (const name of ['readdirSync', 'opendirSync']) wrap(name, true);
  syncBuiltinESMExports();
}
