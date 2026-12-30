import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

// The runner shell must not regress into the retired step/shadow control plane.
// This locks the invariant across the whole daemon source tree, not just the
// retained modules, so a stray re-import of a deleted module fails here.
const SRC_ROOT = fileURLToPath(new URL('../src', import.meta.url));
const SOURCE_EXTENSIONS = ['.ts', '.mts', '.mjs', '.cjs', '.js'] as const;

// A legacy module specifier is either a `step-*` module or the retired
// `shadow-repo`. Directory names that merely start with "step-" as strings
// (e.g. `.step-workspaces` in computer/staging.ts) are runtime data, not
// module references, so only import specifiers and module file names count.
const LEGACY_MODULE_SPECIFIER = /(?:^|\/)(?:step-[^/'"\s]+|shadow-repo)(?:\/|$)/;
const STEP_MODULE_FILE = /(?:^|\/)step-[^/]+\.(?:[cm]?[jt]s)$/;

const RETIRED_ENDPOINTS = [
  '/api/machine/tasks/claim',
  '/api/machine/done/',
  '/api/machine/upload-urls',
  '/api/machine/steer',
  '/api/machine/stop',
] as const;

// Matches `from '...'`, `import('...')`, and `require('...')` specifiers.
const IMPORT_SPECIFIER = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g;

type RetainedModule = {
  readonly rel: string;
  readonly load: () => Promise<object>;
  readonly symbols: readonly string[];
};

const RETAINED_MODULES: readonly RetainedModule[] = [
  {
    rel: 'machine/client.ts',
    load: () => import('../src/machine/client.js'),
    symbols: ['MachineClient', 'MachineApiError'],
  },
  {
    rel: 'machine/credential.ts',
    load: () => import('../src/machine/credential.js'),
    symbols: ['RunnerAccess', 'startRunnerAccess'],
  },
  {
    rel: 'machine/enroll.ts',
    load: () => import('../src/machine/enroll.js'),
    symbols: ['enrollThroughBrowser', 'machineNameSuffix'],
  },
  {
    rel: 'updater/index.ts',
    load: () => import('../src/updater/index.js'),
    symbols: ['createRunnerSelfUpdater', 'SELF_UPDATE_EXIT_CODE'],
  },
  {
    rel: 'machine/runner-launch-agent.ts',
    load: () => import('../src/machine/runner-launch-agent.js'),
    symbols: ['runnerAgentLabel', 'renderRunnerPlist', 'launchdManager'],
  },
  {
    rel: 'machine/process-tree.ts',
    load: () => import('../src/machine/process-tree.js'),
    symbols: ['ProcessTree', 'processStartTime'],
  },
  {
    rel: 'machine/task-sleep-prevention.ts',
    load: () => import('../src/machine/task-sleep-prevention.js'),
    symbols: ['createTaskSleepPrevention'],
  },
  {
    rel: 'workspace/git/index.ts',
    load: () => import('../src/workspace/git/index.js'),
    symbols: ['runGit', 'runGitOk', 'landGitSquash'],
  },
  {
    rel: 'engine/machine-oar-runner.ts',
    load: () => import('../src/engine/machine-oar-runner.js'),
    symbols: ['connectOarMachineRunner'],
  },
  {
    rel: 'backend/memory-hold.ts',
    load: () => import('../src/backend/memory-hold.js'),
    symbols: ['MemoryHold', 'resolveMemoryHoldThresholds'],
  },
  {
    rel: 'machine/browser/refusal.ts',
    load: () => import('../src/machine/browser/refusal.js'),
    symbols: ['ComputerRefusal'],
  },
  {
    rel: 'machine/browser/agent-browser.ts',
    load: () => import('../src/machine/browser/agent-browser.js'),
    symbols: ['runAgentBrowserTool'],
  },
  {
    rel: 'machine/browser/agent-browser-stream.ts',
    load: () => import('../src/machine/browser/agent-browser-stream.js'),
    symbols: ['connectAgentBrowserScreen'],
  },
];

function listSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listSourceFiles(full));
    } else if (entry.isFile() && SOURCE_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) {
      files.push(full);
    }
  }
  return files;
}

function importedSpecifiers(source: string): string[] {
  return [...source.matchAll(IMPORT_SPECIFIER)].map((match) => match[1] ?? '');
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message !== '' ? error.message : String(error);
}

const sourceFiles = listSourceFiles(SRC_ROOT);

describe('OAR runner shell invariants', () => {
  test('enumerates the daemon source tree', () => {
    expect(sourceFiles.length).toBeGreaterThan(0);
    expect(sourceFiles.some((file) => file.endsWith('machine-oar-runner.ts'))).toBe(true);
  });

  test('keeps no legacy step-* or shadow-repo module references', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles) {
      const rel = relative(SRC_ROOT, file);
      if (STEP_MODULE_FILE.test(rel)) {
        offenders.push(`${rel}: legacy step-* module file`);
      }
      const source = readFileSync(file, 'utf8');
      if (source.includes('shadow-repo')) {
        offenders.push(`${rel}: mentions retired shadow-repo`);
      }
      for (const specifier of importedSpecifiers(source)) {
        if (LEGACY_MODULE_SPECIFIER.test(specifier)) {
          offenders.push(`${rel}: imports '${specifier}'`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test('keeps no retired /api/machine endpoints', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles) {
      const rel = relative(SRC_ROOT, file);
      const source = readFileSync(file, 'utf8');
      for (const endpoint of RETIRED_ENDPOINTS) {
        if (source.includes(endpoint)) {
          offenders.push(`${rel}: '${endpoint}'`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test('retains every runner shell module on disk', () => {
    const missing = RETAINED_MODULES.filter((module) => !isFile(join(SRC_ROOT, module.rel)));
    expect(missing.map((module) => module.rel)).toEqual([]);
  });

  test('retained runner shell modules export their entry symbols', async () => {
    const failures: string[] = [];
    for (const module of RETAINED_MODULES) {
      let namespace: Record<string, unknown>;
      try {
        namespace = (await module.load()) as Record<string, unknown>;
      } catch (error) {
        failures.push(`${module.rel}: failed to import (${messageOf(error)})`);
        continue;
      }
      for (const symbol of module.symbols) {
        if (namespace[symbol] === undefined) {
          failures.push(`${module.rel}: missing export '${symbol}'`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  test('process-tree and task-sleep-prevention are reachable from cli.ts', () => {
    const seen = new Set<string>();
    const queue = [join(SRC_ROOT, 'cli.ts')];
    while (queue.length > 0) {
      const file = queue.pop();
      if (file === undefined || seen.has(file) || !isFile(file)) continue;
      seen.add(file);
      const source = readFileSync(file, 'utf8');
      for (const spec of importedSpecifiers(source)) {
        if (!spec.startsWith('.')) continue;
        const base = join(file, '..', spec);
        const candidates = [
          base,
          base.replace(/\.js$/, '.ts'),
          base.replace(/\.js$/, '.tsx'),
          base.replace(/\.mjs$/, '.mts'),
          `${base}.ts`,
          join(base, 'index.ts'),
        ];
        for (const c of candidates) if (isFile(c)) queue.push(c);
      }
    }
    const rels = [...seen].map((f) => relative(SRC_ROOT, f));
    expect(rels).toContain('machine/process-tree.ts');
    expect(rels).toContain('machine/task-sleep-prevention.ts');
  });
});
