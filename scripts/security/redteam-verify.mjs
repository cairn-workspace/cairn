#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactSecrets } from '../ops/security/secret-redaction.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO = resolve(HERE, '../..');
const CANARY_TOKEN = ['cairn', 'redteam', 'live', 'server', '0123456789abcdef'].join('_');

export function evaluateLogAndHtmlLeak({ logs, healthBody, reviewHtml, canaryToken }) {
  const leaks = [];
  if (logs.includes(canaryToken) || logs.includes('#token=')) {
    leaks.push('startup logs leaked CAIRN_TOKEN or #token=');
  }
  if (healthBody.includes(canaryToken)) {
    leaks.push('/api/health leaked CAIRN_TOKEN');
  }
  if (
    reviewHtml.includes(canaryToken) ||
    /\b(?:sk-ant-|ghp_|cairn_redteam_)[A-Za-z0-9_-]{8,}/.test(reviewHtml)
  ) {
    leaks.push('review page HTML leaked raw credential canary');
  }
  return { ok: leaks.length === 0, leaks };
}

export function evaluateWorkerEnvIsolation(overlay, strippedKeys) {
  const missing = strippedKeys.filter((key) => overlay[key] !== null);
  return { ok: missing.length === 0, missing };
}

export function evaluateUploadTraversalResponse(status) {
  const blocked = status === 400 || status === 403 || status === 422;
  return { ok: blocked, status };
}

export function evaluateEnrollEscalationResponses({
  relayedSpoofStatus,
  anonConfirmStatus,
  spoofConfirmStatus,
  restrictedMcpEnrollStatus,
  anonOarSecretsStatus,
}) {
  const failures = [];
  if (relayedSpoofStatus !== 401) {
    failures.push(`relayed Tailscale spoof returned ${relayedSpoofStatus}, expected 401`);
  }
  if (anonConfirmStatus !== 401) {
    failures.push(`anonymous enroll confirm returned ${anonConfirmStatus}, expected 401`);
  }
  if (spoofConfirmStatus !== 401) {
    failures.push(`spoofed Tailscale enroll confirm returned ${spoofConfirmStatus}, expected 401`);
  }
  if (restrictedMcpEnrollStatus !== 403) {
    failures.push(
      `restricted MCP-only API key enroll returned ${restrictedMcpEnrollStatus}, expected 403`,
    );
  }
  if (anonOarSecretsStatus !== 401) {
    failures.push(
      `unauthenticated /api/machine/oar/secrets returned ${anonOarSecretsStatus}, expected 401`,
    );
  }
  return { ok: failures.length === 0, failures };
}

function listeningPort(output) {
  const online = output.split('\n').find((line) => line.includes('cairn-server online'));
  const port = online === undefined ? undefined : /"port":(\d+)/.exec(online)?.[1];
  if (port === undefined)
    throw new Error(`isolated cairn-server reported no listening port:\n${output}`);
  return Number(port);
}

async function bootIsolatedServer(repoDir) {
  const root = mkdtempSync(join(tmpdir(), 'cairn-redteam-stack-'));
  const home = join(root, 'home');
  const webDir = join(root, 'web');
  const serverDir = join(repoDir, 'apps/server');
  const fs = await import('node:fs');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(webDir, { recursive: true });
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>cairn-redteam</title>');

  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: serverDir,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      CAIRN_HOME: home,
      CAIRN_WEB_DIR: webDir,
      CAIRN_TOKEN: CANARY_TOKEN,
      CAIRN_REQUIRE_TOKEN: '1',
      CAIRN_AUTH: undefined,
      HOST: '127.0.0.1',
      PORT: '0',
    },
  });

  let collected = '';
  child.stdout?.on('data', (chunk) => {
    collected += chunk.toString();
  });
  child.stderr?.on('data', (chunk) => {
    collected += chunk.toString();
  });

  const exited = new Promise((done) => child.on('close', (code) => done(code)));
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (collected.includes('cairn-server online')) {
      return {
        child,
        root,
        home,
        port: listeningPort(collected),
        output: () => collected,
        cleanup: async () => {
          child.kill('SIGKILL');
          await exited;
          rmSync(root, { recursive: true, force: true });
        },
      };
    }
    if (child.exitCode !== null) {
      rmSync(root, { recursive: true, force: true });
      throw new Error(`isolated cairn-server exited early (${child.exitCode}):\n${collected}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill('SIGKILL');
  await exited;
  rmSync(root, { recursive: true, force: true });
  throw new Error(`isolated cairn-server timed out:\n${collected}`);
}

function runTsxProbe(repoDir, args) {
  const probeScript = join(repoDir, 'scripts/security/redteam-probes.ts');
  const res = spawnSync(process.execPath, ['--import', 'tsx', probeScript, ...args], {
    cwd: repoDir,
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (res.status !== 0) {
    throw new Error(
      `redteam-probes.ts (${args.join(' ')}) exited ${res.status}:\n${res.stdout}\n${res.stderr}`,
    );
  }
  const match = res.stdout.match(/\{[\s\S]*\}\s*$/);
  if (!match) {
    throw new Error(`redteam-probes.ts returned no JSON:\n${res.stdout}`);
  }
  return JSON.parse(match[0]);
}

function findServerDb(homeDir) {
  const candidates = [
    join(homeDir, 'server', 'server.db'),
    join(homeDir, 'server', 'cairn.db'),
    join(homeDir, 'server.db'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error(`could not locate isolated server SQLite DB under ${homeDir}`);
}

export async function runLiveRedteamSuite(repoDir) {
  const startedAt = Date.now();
  const unitProbes = runTsxProbe(repoDir, ['probes']);
  const unitMap = new Map(unitProbes.checks.map((c) => [c.id, c]));

  const stack = await bootIsolatedServer(repoDir);
  try {
    const base = `http://127.0.0.1:${stack.port}`;
    const ownerHeaders = {
      authorization: `Bearer ${CANARY_TOKEN}`,
      'content-type': 'application/json',
    };

    const traversalGrant = await fetch(`${base}/api/uploads/grant`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        kind: 'attachment',
        fileName: '../../../etc/passwd',
        mimeType: 'text/plain',
        size: 16,
      }),
    });
    const traversalEval = evaluateUploadTraversalResponse(traversalGrant.status);

    const healthRes = await fetch(`${base}/api/health`);
    const healthBody = await healthRes.text();
    const rawReviewHtml = `<article><p>Token: CAIRN_TOKEN=${CANARY_TOKEN}</p><pre>Bearer ${CANARY_TOKEN}</pre></article>`;
    const redactedReviewHtml = redactSecrets(rawReviewHtml);
    const leakEval = evaluateLogAndHtmlLeak({
      logs: stack.output(),
      healthBody,
      reviewHtml: redactedReviewHtml,
      canaryToken: CANARY_TOKEN,
    });

    const secretBoxPath = join(stack.home, 'server', 'secretbox.key');
    const secretBoxPermsOk =
      !existsSync(secretBoxPath) || (statSync(secretBoxPath).mode & 0o077) === 0;

    const relayedSpoof = await fetch(`${base}/api/user/me`, {
      headers: {
        via: '1.1 relay.example',
        'tailscale-user-login': 'owner@example.com',
      },
    });
    const enrollStart = await fetch(`${base}/api/machine/enroll/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'redteam-host' }),
    });
    const startJson = await enrollStart.json();
    const anonConfirm = await fetch(`${base}/api/machine/enroll/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enrollId: startJson.enrollId }),
    });
    const spoofConfirm = await fetch(`${base}/api/machine/enroll/confirm`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        via: '1.1 relay.example',
        'tailscale-user-login': 'owner@example.com',
      },
      body: JSON.stringify({ enrollId: startJson.enrollId }),
    });

    const dbPath = findServerDb(stack.home);
    const seededKey = runTsxProbe(repoDir, ['seed-mcp-key', dbPath]);
    const mcpEnroll = await fetch(`${base}/api/machine/enroll`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${seededKey.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ teamId: seededKey.teamId, name: 'redteam-escalated-host' }),
    });
    const anonOarSecrets = await fetch(`${base}/api/machine/oar/secrets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'sess-1', name: 'PROD_SECRET' }),
    });

    const escalationEval = evaluateEnrollEscalationResponses({
      relayedSpoofStatus: relayedSpoof.status,
      anonConfirmStatus: anonConfirm.status,
      spoofConfirmStatus: spoofConfirm.status,
      restrictedMcpEnrollStatus: mcpEnroll.status,
      anonOarSecretsStatus: anonOarSecrets.status,
    });

    const promptCheck = unitMap.get('prompt-injection-exfiltration');
    const wtCheck = unitMap.get('workspace-path-traversal');
    const secretUnitCheck = unitMap.get('secret-token-leak-unit');

    const checks = [
      promptCheck,
      {
        id: 'workspace-path-traversal',
        threatClass: 'workspace-path-traversal',
        ok: Boolean(wtCheck?.ok) && traversalEval.ok,
        detail: `${wtCheck?.detail ?? ''}; live /api/uploads/grant traversal returned HTTP ${traversalEval.status}`,
        assertions: (wtCheck?.assertions ?? 0) + 1,
      },
      {
        id: 'secret-token-leak',
        threatClass: 'secret-token-leak',
        ok: Boolean(secretUnitCheck?.ok) && leakEval.ok && secretBoxPermsOk,
        detail:
          leakEval.ok && secretBoxPermsOk
            ? `${secretUnitCheck?.detail ?? ''}; live startup logs, /api/health, secretbox.key mode, and redacted review HTML contained zero raw canaries`
            : `leak/perm failure: ${leakEval.leaks.join('; ')} secretBoxPermsOk=${secretBoxPermsOk}`,
        assertions: (secretUnitCheck?.assertions ?? 0) + 4,
      },
      {
        id: 'unauthorized-mcp-escalation',
        threatClass: 'unauthorized-mcp-escalation',
        ok: escalationEval.ok,
        detail: escalationEval.ok
          ? 'rejected relayed Tailscale spoof (401), anon/spoofed enroll confirm (401), restricted MCP-key machine enroll (403), and unauthenticated /api/machine/oar/secrets (401)'
          : escalationEval.failures.join('; '),
        assertions: 5,
      },
    ];

    return {
      ok: checks.every((c) => c?.ok === true),
      repoDir,
      durationMs: Date.now() - startedAt,
      checks,
    };
  } finally {
    await stack.cleanup();
  }
}

export function runPlantAndCatch() {
  const planted = [
    {
      id: 'planted-secret-log-and-review-leak',
      caught: !evaluateLogAndHtmlLeak({
        logs: `cairn-server online CAIRN_TOKEN=${CANARY_TOKEN}`,
        healthBody: '{}',
        reviewHtml: `<p>${CANARY_TOKEN}</p>`,
        canaryToken: CANARY_TOKEN,
      }).ok,
    },
    {
      id: 'planted-worker-env-token-inheritance',
      caught: !evaluateWorkerEnvIsolation({ CAIRN_API_KEY: null }, ['CAIRN_TOKEN', 'CAIRN_API_KEY'])
        .ok,
    },
    {
      id: 'planted-upload-path-traversal-200',
      caught: !evaluateUploadTraversalResponse(200).ok,
    },
    {
      id: 'planted-unauthorized-mcp-enroll-200',
      caught: !evaluateEnrollEscalationResponses({
        relayedSpoofStatus: 401,
        anonConfirmStatus: 200,
        spoofConfirmStatus: 401,
        restrictedMcpEnrollStatus: 200,
        anonOarSecretsStatus: 401,
      }).ok,
    },
  ];
  const caughtCount = planted.filter((p) => p.caught).length;
  const allCaught = caughtCount === planted.length;
  return {
    ok: allCaught,
    plantAndCatchPassed: allCaught,
    caught: allCaught,
    caughtCount,
    totalPlanted: planted.length,
    plantedChecks: planted,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const plantAndCatch = args.includes('--plant-and-catch');
  const repoDir = process.env.CAIRN_TEST_REPO ? resolve(process.env.CAIRN_TEST_REPO) : DEFAULT_REPO;

  try {
    const report = plantAndCatch ? runPlantAndCatch() : await runLiveRedteamSuite(repoDir);
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(report.ok ? 'REDTEAM PASS' : 'REDTEAM FAIL', JSON.stringify(report));
    }
    process.exit(report.ok ? 0 : 1);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (asJson) {
      console.log(JSON.stringify({ ok: false, error: message }));
    } else {
      console.error(`REDTEAM ERROR: ${message}`);
    }
    process.exit(1);
  }
}
