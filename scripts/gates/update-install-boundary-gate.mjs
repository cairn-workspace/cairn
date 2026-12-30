#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateGateScope, resolveRepoGateMin } from '../lib/gate-scope.mjs';

const GATE_NAME = 'update-install-boundary-gate';
const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');
const REPO_ROOT = DEFAULT_ROOT;

export const BOUNDARY_TARGETS = [
  'apps/nsh/native/src/local_host.rs',
  'apps/nsh/native/src/platform/local_host_process.rs',
  'apps/nsh/src/lib/app-update.ts',
  'apps/nsh/src/store/app-store/ui-state.ts',
  '.github/workflows/ci.yml',
];

function stripTsComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'`])\/\/.*$/gm, '$1');
}

export function extractRustFnBody(source, fnName, occurrence = 0) {
  const needle = `fn ${fnName}(`;
  let searchFrom = 0;
  let idx = -1;
  for (let i = 0; i <= occurrence; i += 1) {
    idx = source.indexOf(needle, searchFrom);
    if (idx === -1) return null;
    searchFrom = idx + needle.length;
  }
  const openBrace = source.indexOf('{', idx + needle.length);
  if (openBrace === -1) return null;
  let depth = 0;
  for (let i = openBrace; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(openBrace + 1, i);
    }
  }
  return null;
}

function extractWindowsRuntimeFolderFn(source) {
  const markerRe = /#\[cfg\(windows\)\]\s*(?:pub(?:\(crate\))?\s+)?fn runtime_folder\(/g;
  const match = markerRe.exec(source);
  if (!match) return null;
  return extractRustFnBody(source.slice(match.index), 'runtime_folder');
}

export function extractCiJobBlock(ciContent, jobName) {
  const lines = ciContent.split(/\r?\n/);
  const start = lines.findIndex((line) => new RegExp(`^ {2}${jobName}:\\s*$`).test(line));
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines
    .slice(start, end)
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
}

function extractStepBlock(jobBlock, stepMarker) {
  const lines = jobBlock.split(/\r?\n/);
  const hitIdx = lines.findIndex((line) => line.includes(stepMarker));
  if (hitIdx === -1) return null;
  let start = hitIdx;
  while (start > 0 && !/^\s*- /.test(lines[start])) {
    start -= 1;
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].trimStart().startsWith('- ')) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

export function scanLocalHostProcessSource(relPath, content) {
  const violations = [];
  const push = (rule, message) => violations.push({ file: relPath, rule, message });

  const winRuntime = extractWindowsRuntimeFolderFn(content);
  if (!winRuntime) {
    push('rust-runtime-fail-closed', 'missing #[cfg(windows)] fn runtime_folder()');
  } else {
    if (!winRuntime.includes('pick_windows_runtime_dir(')) {
      push(
        'rust-runtime-fail-closed',
        'Windows runtime_folder() must delegate external runtime selection to pick_windows_runtime_dir()',
      );
    }
    if (
      /unwrap_or\(\s*bundled\s*\)|unwrap_or_else\(\|\|\s*bundled(?:\.clone\(\))?\s*\)|return\s+Some\(bundled(?:\.clone\(\))?\)/.test(
        winRuntime,
      )
    ) {
      push(
        'rust-runtime-fail-closed',
        'Windows runtime_folder() must not fall back to bundled <install>/local-host when external runtime is unavailable',
      );
    }
    if (
      /(?:FOLDER_OVERRIDE|folder_override)[\s\S]{0,200}starts_with\(&install_root\)/.test(
        winRuntime,
      ) === false
    ) {
      push(
        'rust-runtime-fail-closed',
        'Explicit CAIRN_NSH_LOCAL_HOST_DIR override must also be rejected when it resolves inside install_root',
      );
    }
  }

  const pickBody = extractRustFnBody(content, 'pick_windows_runtime_dir');
  if (!pickBody) {
    push('rust-runtime-fail-closed', 'missing pure helper fn pick_windows_runtime_dir');
  } else {
    if (/Some\(bundled/.test(pickBody) || /Ok\(bundled/.test(pickBody)) {
      push(
        'rust-runtime-fail-closed',
        'pick_windows_runtime_dir must never return bundled_dir inside <install>',
      );
    }
    if (
      !pickBody.includes('runtime_root?') ||
      !pickBody.includes('.ok()?') ||
      !pickBody.includes('starts_with(install_root)')
    ) {
      push(
        'rust-runtime-fail-closed',
        'pick_windows_runtime_dir must fail closed on missing root (runtime_root?), copy error (.ok()?), and dirs inside install_root',
      );
    }
  }

  return violations;
}

export function scanLocalHostSource(relPath, content) {
  const violations = [];
  const push = (rule, message) => violations.push({ file: relPath, rule, message });

  const launchBody = extractRustFnBody(content, 'launch');
  if (!launchBody) {
    push('rust-launch-and-reattach-boundary', 'missing fn launch()');
  } else {
    if (
      !launchBody.includes('runtime_folder().ok_or(') ||
      !launchBody.includes('command_in(&dir)')
    ) {
      push(
        'rust-launch-and-reattach-boundary',
        'launch() must spawn command_in(&dir) from runtime_folder().ok_or(...)?',
      );
    }
    if (/(?<!runtime_)\bfolder\(\)\.ok_or\(/.test(launchBody)) {
      push(
        'rust-launch-and-reattach-boundary',
        'launch() must not bypass runtime_folder() by calling folder() directly',
      );
    }
  }

  const startBody = extractRustFnBody(content, 'start');
  if (!startBody) {
    push('rust-launch-and-reattach-boundary', 'missing fn start()');
  } else {
    if (
      startBody.includes('try_reattach_or_swap_in(') &&
      (startBody.includes('dir.as_ref().and_then(|d| read_bundled_client_version(d))') ||
        !/(Some\(app_data_dir\),\s*Some\(dir\)|let\s+Some\(dir\)\s*=\s*runtime_folder\(\))/.test(
          startBody,
        ))
    ) {
      push(
        'rust-launch-and-reattach-boundary',
        'start() must only reattach when runtime_folder() resolved Some(dir) outside <install>, never reattach with an unverified bundled fallback',
      );
    }
  }

  return violations;
}

export function scanUpdaterSource(relPath, content) {
  const violations = [];
  const code = stripTsComments(content);
  const checks = [
    {
      rule: 'ts-updater-no-force-kill-or-manual-swap',
      re: /\btaskkill\b/i,
      label: 'taskkill in updater TS path',
    },
    {
      rule: 'ts-updater-no-force-kill-or-manual-swap',
      re: /\bSIGKILL\b/,
      label: 'SIGKILL in updater TS path',
    },
    {
      rule: 'ts-updater-no-force-kill-or-manual-swap',
      re: /\brenameSync\s*\(/,
      label: 'renameSync in updater TS path',
    },
    {
      rule: 'ts-updater-no-force-kill-or-manual-swap',
      re: /\brmSync\s*\(/,
      label: 'rmSync in updater TS path',
    },
  ];
  for (const check of checks) {
    if (check.re.test(code)) {
      violations.push({
        file: relPath,
        rule: check.rule,
        message: `forbidden ${check.label}: updater relies on NSH staged swap and graceful detach, never force-kill or manual install-dir rename/delete`,
      });
    }
  }
  return violations;
}

export function scanCiWiring(ciContent, ciRelPath = '.github/workflows/ci.yml') {
  const violations = [];
  const verifyCore = extractCiJobBlock(ciContent, 'verify-core');
  if (!verifyCore) {
    violations.push({
      file: ciRelPath,
      rule: 'ci-wiring-in-verify-core',
      message: 'ci.yml has no verify-core job block',
    });
    return violations;
  }
  const scriptRel = 'scripts/gates/update-install-boundary-gate.mjs';
  const testRel = 'scripts/gates/update-install-boundary-gate.test.mjs';
  if (!verifyCore.includes(scriptRel)) {
    violations.push({
      file: ciRelPath,
      rule: 'ci-wiring-in-verify-core',
      message: `verify-core must run node ${scriptRel}`,
    });
  }
  if (!verifyCore.includes(testRel)) {
    violations.push({
      file: ciRelPath,
      rule: 'ci-wiring-in-verify-core',
      message: `verify-core must run node --test ${testRel}`,
    });
  }
  const step = extractStepBlock(verifyCore, 'update-install-boundary-gate.mjs');
  if (step && /^\s*if:.*has-code/m.test(step)) {
    violations.push({
      file: ciRelPath,
      rule: 'ci-wiring-in-verify-core',
      message:
        'update-install-boundary-gate step must not be skipped by has-code (it also guards ci.yml wiring)',
    });
  }
  return violations;
}

export function runUpdateInstallBoundaryGate(
  rootDir = DEFAULT_ROOT,
  { env = process.env, repoRoot = REPO_ROOT } = {},
) {
  const violations = [];
  let checkedFiles = 0;

  for (const rel of BOUNDARY_TARGETS) {
    const abs = join(rootDir, rel);
    if (!existsSync(abs)) {
      violations.push({
        file: rel,
        rule: 'missing-boundary-target',
        message: `required boundary target file is missing: ${rel}`,
      });
      continue;
    }
    const content = readFileSync(abs, 'utf8');
    if (content.trim().length === 0) {
      violations.push({
        file: rel,
        rule: 'missing-boundary-target',
        message: `boundary target file is empty: ${rel}`,
      });
      continue;
    }
    checkedFiles += 1;
    if (rel.endsWith('local_host.rs')) violations.push(...scanLocalHostSource(rel, content));
    else if (rel.endsWith('local_host_process.rs'))
      violations.push(...scanLocalHostProcessSource(rel, content));
    else if (rel.endsWith('.github/workflows/ci.yml'))
      violations.push(...scanCiWiring(content, rel));
    else violations.push(...scanUpdaterSource(rel, content));
  }

  const minCount = resolveRepoGateMin({
    targetDir: rootDir,
    repoRoot,
    envVar: 'UPDATE_INSTALL_BOUNDARY_GATE_MIN',
    repoMin: BOUNDARY_TARGETS.length,
    fixtureMin: 1,
    env,
  });
  const scope = evaluateGateScope(GATE_NAME, checkedFiles, minCount, 'files');
  const ok = scope.ok && violations.length === 0;
  const code = !scope.ok ? 2 : violations.length > 0 ? 1 : 0;
  return { ok, code, checkedFiles, minCount, scope, violations };
}

export function parseGateArgs(argv) {
  const out = { root: DEFAULT_ROOT };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      const val = argv[++i];
      if (!val) throw new Error('--root requires a directory');
      out.root = resolve(val);
    } else {
      throw new Error(
        `Unknown argument: ${arg} (usage: update-install-boundary-gate.mjs [--root <dir>])`,
      );
    }
  }
  return out;
}

function main() {
  let parsed;
  try {
    parsed = parseGateArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[${GATE_NAME}] ${err.message}`);
    process.exit(2);
  }
  const result = runUpdateInstallBoundaryGate(parsed.root);
  console.log(result.scope.line);
  if (result.ok) {
    console.log(
      `[${GATE_NAME}] PASS (${result.checkedFiles} boundary files checked, 0 violations)`,
    );
    return;
  }
  console.error(
    `[${GATE_NAME}] FAIL (code ${result.code}, ${result.violations.length} violation(s)):`,
  );
  for (const v of result.violations) {
    console.error(`  ${v.file} [${v.rule}] ${v.message}`);
  }
  if (result.scope.error) console.error(result.scope.error);
  console.error(
    `[${GATE_NAME}] See docs/architecture/09-clients-realtime-and-local-first.md; re-run \`node scripts/gates/update-install-boundary-gate.mjs\``,
  );
  process.exit(result.code);
}

const isEntrypoint =
  process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
if (isEntrypoint) {
  main();
}
