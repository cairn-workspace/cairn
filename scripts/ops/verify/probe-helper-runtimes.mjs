#!/usr/bin/env node
/**
 * P0 probe for docs/design/hierarchical-workers-2026-12-12.md (§8 P0).
 *
 * Probes every built-in @botiverse/oar runtime on this host in a Runner-like
 * environment:
 *  - installation() (installed / version / via / command)
 *  - authStatus() (bounded timeout)
 *  - sessionCapabilities(installation) (steer, stopTask, images, mcpTransports,
 *    taskEventTypes, subagentResults, refusedSessionOptions)
 *  - createSubagents({ runtimes }) spawnable() check
 *  - ACP-as-OAR-Runtime compatibility check with createSubagents({ runtimes })
 *
 * Emits a structured JSON report to stdout (or --out <path>).
 */

import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const oarEntry = pathToFileURL(
  resolve(REPO_ROOT, 'packages/oar-runtime/node_modules/@botiverse/oar/dist/index.js'),
).href;
const oarAgentsEntry = pathToFileURL(
  resolve(REPO_ROOT, 'packages/oar-runtime/node_modules/@botiverse/oar/dist/agents/index.js'),
).href;

const oar = await import(oarEntry);
const oarAgents = await import(oarAgentsEntry);

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms (${label})`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

const RUNTIME_ENTRIES = [
  ['claude', () => oar.claudeRuntime],
  ['codex', () => oar.codexRuntime],
  ['antigravity', () => oar.antigravityRuntime],
  ['devin', () => oar.devinRuntime],
  ['opencode', () => oar.opencodeRuntime],
  ['pi', () => oar.piRuntime],
  ['cursor', () => oar.createCursorRuntime({})],
  ['kimi', () => oar.kimiRuntime],
  ['grok', () => oar.grokRuntime],
  ['qwen', () => oar.qwenRuntime],
  ['qoder', () => oar.qoderRuntime],
  ['codebuddy', () => oar.codebuddyRuntime],
  ['factory', () => oar.factoryRuntime],
  ['bottega', () => oar.bottegaRuntime],
  ['dsh', () => oar.dshRuntime],
];

const results = [];
const instantiatedRuntimes = [];

for (const [id, factory] of RUNTIME_ENTRIES) {
  const startedAt = Date.now();
  const entry = {
    id,
    execution: null,
    installation: null,
    auth: null,
    capabilities: null,
    refusedSessionOptions: null,
    staticRefusedSessionOptions: null,
    supportsEnv: null,
    supportsMcp: null,
    supportsDisallowedTools: null,
    supportsNativePermissions: null,
    supportsSteer: null,
    supportsStopTask: null,
    supportsImages: null,
    hasListModels: false,
    hasAccountUsage: false,
    probeMs: 0,
    error: null,
  };

  try {
    const rt = factory();
    instantiatedRuntimes.push(rt);
    entry.execution = rt.execution ?? null;
    entry.staticRefusedSessionOptions = rt.refusedSessionOptions ?? null;
    entry.hasListModels = typeof rt.listModels === 'function';
    entry.hasAccountUsage = typeof rt.accountUsage === 'function';

    if (typeof rt.installation === 'function') {
      const inst = await withTimeout(rt.installation(), 10_000, `${id}.installation`);
      entry.installation = inst;
      if (inst?.kind === 'available') {
        const caps =
          typeof rt.sessionCapabilities === 'function'
            ? rt.sessionCapabilities(inst)
            : oar.installedSessionCapabilities(rt, inst);
        entry.capabilities = caps ?? null;
        const refused = {
          ...(rt.refusedSessionOptions ?? {}),
          ...(caps?.refusedSessionOptions ?? {}),
        };
        entry.refusedSessionOptions = Object.keys(refused).length > 0 ? refused : {};
        entry.supportsEnv = !('env' in refused);
        entry.supportsMcp = !('mcpServers' in refused);
        entry.supportsDisallowedTools = !('disallowedTools' in refused);
        entry.supportsNativePermissions = !('nativePermissions' in refused);
        entry.supportsSteer = caps?.steer ?? null;
        entry.supportsStopTask = caps?.stopTask ?? null;
        entry.supportsImages = caps?.images ?? null;

        if (typeof rt.authStatus === 'function') {
          try {
            const auth = await withTimeout(rt.authStatus(inst), 10_000, `${id}.authStatus`);
            entry.auth = auth;
          } catch (authErr) {
            entry.auth = { kind: 'error', error: String(authErr?.message ?? authErr) };
          }
        } else {
          entry.auth = { kind: 'unsupported' };
        }
      }
    }
  } catch (err) {
    entry.error = String(err?.message ?? err);
  }

  entry.probeMs = Date.now() - startedAt;
  results.push(entry);
}

// Check createSubagents({ runtimes }) spawnable() across all 15 built-in runtimes
let spawnable = null;
let spawnableError = null;
try {
  const crew = oarAgents.createSubagents({ runtimes: instantiatedRuntimes });
  if (typeof crew.spawnable === 'function') {
    spawnable = await withTimeout(crew.spawnable(), 15_000, 'createSubagents.spawnable');
  } else {
    spawnable = { note: 'crew.spawnable is not a function', keys: Object.keys(crew) };
  }
  await crew.close?.();
} catch (err) {
  spawnableError = String(err?.message ?? err);
}

// Check whether a custom OAR-shaped Runtime wrapper (prototype for AcpSessionRuntime)
// is accepted by createSubagents({ runtimes }) and reported by spawnable().
let acpWrapperCheck = null;
try {
  const fakeAcpRuntime = oar.defineRuntime({
    id: 'acp',
    installation: async () => ({
      kind: 'available',
      via: 'executable',
      command: 'acp-custom-agent',
      version: '1.0.0',
    }),
    session: async () => {
      throw new Error('probe-only: session not opened');
    },
    refusedSessionOptions: {
      nativePermissions: 'ACP adapter auto-answers permissions per Cairn policy',
    },
  });
  const acpCrew = oarAgents.createSubagents({ runtimes: [fakeAcpRuntime] });
  const acpSpawnable = typeof acpCrew.spawnable === 'function' ? await acpCrew.spawnable() : null;
  await acpCrew.close?.();
  acpWrapperCheck = {
    acceptedByDefineRuntime: true,
    runtimeId: fakeAcpRuntime.id,
    spawnable: acpSpawnable,
  };
} catch (err) {
  acpWrapperCheck = {
    acceptedByDefineRuntime: false,
    error: String(err?.message ?? err),
  };
}

const report = {
  generatedAt: new Date().toISOString(),
  nodeVersion: process.version,
  platform: process.platform,
  arch: process.arch,
  oarVersion: (() => {
    const req = createRequire(import.meta.url);
    return req(resolve(REPO_ROOT, 'packages/oar-runtime/node_modules/@botiverse/oar/package.json'))
      .version;
  })(),
  runtimes: results,
  subagentsSpawnable: spawnable,
  subagentsSpawnableError: spawnableError,
  acpWrapperCheck,
};

const outIdx = process.argv.indexOf('--out');
const json = `${JSON.stringify(report, null, 2)}\n`;
if (outIdx !== -1 && process.argv[outIdx + 1]) {
  writeFileSync(process.argv[outIdx + 1], json, 'utf8');
  console.log(`wrote ${process.argv[outIdx + 1]}`);
} else {
  process.stdout.write(json);
}
