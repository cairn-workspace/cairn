#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { countLines } from './file-lines-ratchet.mjs';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');

export const MODULE_SPLIT_BUDGETS = [
  {
    name: 'daemon/git',
    facade: 'apps/daemon/src/git.ts',
    facadeMaxLines: 120,
    subDir: 'apps/daemon/src/git',
    subModules: ['exec.ts', 'inspect.ts', 'worktree.ts', 'publish.ts'],
  },
  {
    name: 'daemon/helper-crew',
    facade: 'apps/daemon/src/runtime/oar/helper-crew.ts',
    facadeMaxLines: 600,
    subDir: 'apps/daemon/src/runtime/oar/helper-crew',
    subModules: [
      'types.ts',
      'git-workspace.ts',
      'readonly-runtime.ts',
      'launch.ts',
      'status-sync.ts',
      'reclaim.ts',
      'host-tools.ts',
    ],
    subMaxLines: 600,
  },
  {
    name: 'daemon/machine-oar-runner',
    facade: 'apps/daemon/src/machine-oar-runner.ts',
    facadeMaxLines: 600,
    subDir: 'apps/daemon/src/machine-oar-runner',
    subModules: [
      'types.ts',
      'enrollment.ts',
      'capabilities.ts',
      'presence.ts',
      'workspace-reclaim.ts',
      'stream-handlers.ts',
      'shutdown.ts',
    ],
  },
  {
    name: 'daemon/oar-git-receipt',
    facade: 'apps/daemon/src/oar-git-receipt.ts',
    facadeMaxLines: 160,
    subDir: 'apps/daemon/src/oar-git-receipt',
    subModules: ['remote-git.ts', 'custom-ship.ts', 'remote-landing.ts', 'build-receipt.ts'],
    subMaxLines: 500,
  },
  {
    name: 'daemon/self-update',
    facade: 'apps/daemon/src/self-update.ts',
    facadeMaxLines: 420,
    subDir: 'apps/daemon/src/self-update',
    subModules: ['state.ts', 'install.ts', 'archive.ts'],
  },
  {
    name: 'daemon/workspace',
    facade: 'apps/daemon/src/workspace.ts',
    facadeMaxLines: 350,
    subDir: 'apps/daemon/src/workspace',
    subModules: ['paths.ts', 'setup-env.ts', 'prepare.ts', 'reclaim.ts'],
  },
  {
    name: 'server/github',
    facade: 'apps/server/src/lib/github.ts',
    facadeMaxLines: 120,
    subDir: 'apps/server/src/lib/github',
    subModules: ['client.ts', 'pulls.ts', 'repos-and-lists.ts', 'gate-raw.ts', 'oauth.ts'],
    subMinLines: 51,
    subMaxLines: 600,
  },
  {
    name: 'server/mcp-paste-parser',
    facade: 'apps/server/src/services/integrations/mcp-paste-parser.ts',
    facadeMaxLines: 160,
    subDir: 'apps/server/src/services/integrations',
    subModules: [
      'mcp-paste-types.ts',
      'mcp-paste-shell.ts',
      'mcp-paste-normalize.ts',
      'mcp-paste-formats.ts',
    ],
    subMinLines: 41,
    subMaxLines: 450,
  },
  {
    name: 'server/mcp-servers',
    facade: 'apps/server/src/services/integrations/mcp-servers.ts',
    facadeMaxLines: 200,
    subDir: 'apps/server/src/services/integrations',
    subModules: [
      'mcp-servers-store.ts',
      'mcp-servers-crud.ts',
      'mcp-servers-probe.ts',
      'mcp-servers-oauth.ts',
      'mcp-servers-runtime.ts',
    ],
    subMaxLines: 700,
  },
  {
    name: 'server/oar-coordinator-supervisor',
    facade: 'apps/server/src/services/coordinator/oar-coordinator-supervisor.ts',
    facadeMaxLines: 449,
    subDir: 'apps/server/src/services/coordinator/oar-coordinator-supervisor',
    subModules: [
      'types.ts',
      'prompts.ts',
      'session-lifecycle.ts',
      'compaction.ts',
      'turn-execution.ts',
      'steer.ts',
    ],
    subMinLines: 21,
    subMaxLines: 999,
  },
  {
    name: 'server/oar-streams-routes',
    facade: 'apps/server/src/routes/oar-streams.ts',
    facadeMaxLines: 119,
    subDir: 'apps/server/src/routes/oar-streams',
    subModules: [
      'schemas.ts',
      'shared.ts',
      'provider-failure.ts',
      'machine-host-tools.ts',
      'machine-host-attachments.ts',
      'machine-session-streams.ts',
      'machine-session-status.ts',
      'owner-sse-replay.ts',
      'owner-control.ts',
    ],
    subMinLines: 21,
    subMaxLines: 649,
  },
  {
    name: 'server/oar-worker-dispatch',
    facade: 'apps/server/src/services/oar/oar-worker-dispatch.ts',
    facadeMaxLines: 250,
    subDir: 'apps/server/src/services/oar',
    subModules: [
      'worker-dispatch-routing.ts',
      'worker-dispatch-runner-selection.ts',
      'worker-dispatch-event-plan.ts',
      'worker-dispatch-followup-store.ts',
      'worker-dispatch-core.ts',
      'worker-dispatch-presence-and-quota.ts',
      'worker-dispatch-followup-relay.ts',
    ],
    subMaxLines: 1100,
  },
  {
    name: 'server/oar-worker-todo-sync',
    facade: 'apps/server/src/services/oar/oar-worker-todo-sync.ts',
    facadeMaxLines: 80,
    subDir: 'apps/server/src/services/oar',
    subModules: [
      'worker-todo-sync-state.ts',
      'worker-todo-sync-deliverables.ts',
      'worker-todo-sync-prompts.ts',
      'worker-todo-sync-lifecycle.ts',
    ],
    subMaxLines: 550,
  },
  {
    name: 'server/projects-git',
    facade: 'apps/server/src/services/projects/git.ts',
    facadeMaxLines: 60,
    subDir: 'apps/server/src/services/projects',
    subModules: ['git-repo-ref.ts', 'git-read-source.ts', 'git-read-ops.ts'],
    subMaxLines: 500,
  },
  {
    name: 'server/providers',
    facade: 'apps/server/src/services/providers/providers.ts',
    facadeMaxLines: 100,
    subDir: 'apps/server/src/services/providers',
    subModules: [
      'provider-harness-sources.ts',
      'provider-model-sources.ts',
      'provider-mutations.ts',
    ],
    subMaxLines: 450,
  },
  {
    name: 'server/resources-routes',
    facade: 'apps/server/src/routes/resources.ts',
    facadeMaxLines: 400,
    subDir: 'apps/server/src/routes/resources',
    exactSubDirMatch: true,
    subModules: [
      'accounts.ts',
      'deps.ts',
      'github-oauth.ts',
      'mcp-connectors.ts',
      'providers.ts',
      'schedules-and-machines.ts',
      'secrets.ts',
      'skills.ts',
      'tracing.ts',
      'web-search.ts',
    ],
    subMaxLines: 500,
  },
  {
    name: 'server/schedules',
    facade: 'apps/server/src/services/schedules/schedules.ts',
    facadeMaxLines: 120,
    subDir: 'apps/server/src/services/schedules',
    subModules: [
      'schedule-cadence.ts',
      'schedule-dispatch.ts',
      'schedule-crud.ts',
      'schedule-history.ts',
    ],
    subMaxLines: 700,
  },
];

export function runModuleSplitBudgets({
  rootDir = DEFAULT_ROOT,
  budgets = MODULE_SPLIT_BUDGETS,
} = {}) {
  const failures = [];
  for (const spec of budgets) {
    const facadeAbs = resolve(rootDir, spec.facade);
    if (!existsSync(facadeAbs)) {
      failures.push(`${spec.name}: missing facade ${spec.facade}`);
    } else {
      const lines = countLines(readFileSync(facadeAbs, 'utf8'));
      if (lines > spec.facadeMaxLines) {
        failures.push(
          `${spec.name}: facade ${spec.facade} has ${lines} lines (budget <= ${spec.facadeMaxLines})`,
        );
      }
    }

    const subDirAbs = resolve(rootDir, spec.subDir);
    if (spec.exactSubDirMatch) {
      if (!existsSync(subDirAbs)) {
        failures.push(`${spec.name}: missing directory ${spec.subDir}`);
      } else {
        const actual = readdirSync(subDirAbs)
          .filter((name) => name.endsWith('.ts'))
          .sort();
        const expected = [...spec.subModules].sort();
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          failures.push(
            `${spec.name}: ${spec.subDir} files mismatch (actual: ${actual.join(', ')}; expected: ${expected.join(', ')})`,
          );
        }
      }
    }

    for (const file of spec.subModules) {
      const modAbs = resolve(subDirAbs, file);
      if (!existsSync(modAbs)) {
        failures.push(`${spec.name}: missing submodule ${spec.subDir}/${file}`);
        continue;
      }
      if (spec.subMinLines !== undefined || spec.subMaxLines !== undefined) {
        const lines = countLines(readFileSync(modAbs, 'utf8'));
        if (spec.subMinLines !== undefined && lines < spec.subMinLines) {
          failures.push(
            `${spec.name}: submodule ${spec.subDir}/${file} has ${lines} lines (min >= ${spec.subMinLines})`,
          );
        }
        if (spec.subMaxLines !== undefined && lines > spec.subMaxLines) {
          failures.push(
            `${spec.name}: submodule ${spec.subDir}/${file} has ${lines} lines (budget <= ${spec.subMaxLines})`,
          );
        }
      }
    }
  }
  return { ok: failures.length === 0, checked: budgets.length, failures };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const result = runModuleSplitBudgets();
  if (!result.ok) {
    console.error(`[module-split-budgets] FAILED (${result.failures.length} violation(s)):`);
    for (const failure of result.failures) {
      console.error(`  - ${failure}`);
    }
    process.exit(1);
  }
  console.log(`[module-split-budgets] ok (${result.checked} split module groups checked)`);
}
