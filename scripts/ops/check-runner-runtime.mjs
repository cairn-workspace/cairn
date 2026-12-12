import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// What an OAR runner loads from its own tree at run time. @botiverse/oar is the runner's OAR
// dependency: deploying it brings in the runtime SDKs that OAR ships as optional dependencies.
// Pi's rpc-entry is the file OAR spawns for a Pi session on that bundled SDK.
export const RUNNER_RUNTIME_ENTRIES = [
  '@botiverse/oar',
  '@earendil-works/pi-coding-agent/rpc-entry',
];

// Evaluated with dist/ as the working directory, so `import.meta.resolve` walks the same
// node_modules chain, with the same `import` export conditions, as dist/cli.mjs does.
const RESOLVE_LIKE_CLI = `
const answers = {};
for (const specifier of JSON.parse(process.argv[1])) {
  try {
    answers[specifier] = { url: import.meta.resolve(specifier) };
  } catch (error) {
    answers[specifier] = { error: error.message.split('\\n')[0] };
  }
}
process.stdout.write(JSON.stringify(answers));
`;

export function resolveRunnerRuntime(runnerDir) {
  const unresolvedRoot = resolve(runnerDir);
  const unresolvedCli = join(unresolvedRoot, 'dist', 'cli.mjs');
  if (!existsSync(unresolvedCli)) throw new Error(`${unresolvedCli} is missing`);
  const root = realpathSync(unresolvedRoot);
  const cli = join(root, 'dist', 'cli.mjs');
  const child = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', RESOLVE_LIKE_CLI, JSON.stringify(RUNNER_RUNTIME_ENTRIES)],
    { cwd: dirname(cli), encoding: 'utf8' },
  );
  if (child.error) {
    throw new Error(`resolving from ${cli} failed: ${child.error.message}`);
  }
  if (child.status !== 0) {
    const detail =
      (child.stderr ?? '').trim() ||
      (child.signal ? `terminated by ${child.signal}` : `exit ${child.status}`);
    throw new Error(`resolving from ${cli} failed: ${detail}`);
  }
  const answers = JSON.parse(child.stdout);
  const entries = {};
  const problems = [];
  for (const specifier of RUNNER_RUNTIME_ENTRIES) {
    const { url, error } = answers[specifier];
    if (error !== undefined) {
      problems.push(`cannot resolve ${specifier}: ${error}`);
      continue;
    }
    const file = fileURLToPath(url);
    const inside = relative(root, file);
    if (inside.startsWith('..') || isAbsolute(inside)) {
      problems.push(`${specifier} resolves outside the runner, to ${file}`);
    } else if (!existsSync(file)) {
      problems.push(`${specifier} resolves to ${file}, which is missing`);
    } else {
      entries[specifier] = file;
    }
  }
  if (problems.length > 0) throw new Error(problems.join('; '));
  return entries;
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.filename === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMain()) {
  const args = process.argv.slice(2);
  if (args.length !== 1) {
    console.error('usage: check-runner-runtime.mjs <runner dir>');
    process.exit(2);
  }
  const [runnerDir] = args;
  try {
    for (const [specifier, file] of Object.entries(resolveRunnerRuntime(runnerDir))) {
      console.log(`runner OAR runtime: ${specifier} -> ${file}`);
    }
  } catch (error) {
    console.error(
      `the runner in ${runnerDir} cannot run OAR sessions: ${error instanceof Error ? error.message : error}`,
    );
    process.exit(1);
  }
}
