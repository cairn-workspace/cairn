#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';

/**
 * s188 OOM fault test:
 * Launches a memory-allocating child inside `cairn-lanes.slice` with a bounded MemoryMax
 * (default 128M) so it deterministically hits the cgroup OOM killer while polling prod
 * `/health` every 200ms. Proves the runaway test is OOM-killed inside `cairn-lanes.slice`
 * while prod services in `cairn-prod.slice` stay HTTP 200 with unchanged PIDs throughout.
 */
export async function runOomFaultTest({
  healthUrl = process.env.CAIRN_PROD_HEALTH_URL || 'http://127.0.0.1:8787/health',
  scopeMemoryMax = '128M',
  allocMb = 256,
} = {}) {
  const getProdPids = () => {
    const out = {};
    for (const unit of ['cairn-server.service', 'cairn-proxy.service', 'cairn-daemon.service']) {
      try {
        out[unit] = execFileSync(
          'systemctl',
          ['--user', 'show', unit, '--property=MainPID', '--value'],
          { encoding: 'utf8' },
        ).trim();
      } catch {
        out[unit] = null;
      }
    }
    return out;
  };

  const pidsBefore = getProdPids();
  const healthSamples = [];
  let polling = true;

  const pollLoop = (async () => {
    while (polling) {
      const ts = Date.now();
      try {
        const res = await fetch(healthUrl, { signal: AbortSignal.timeout(2_000) });
        healthSamples.push({ ts, status: res.status, ok: res.status === 200 });
      } catch (err) {
        healthSamples.push({
          ts,
          status: null,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  })();

  const hogCode = `
    const chunks = [];
    for (let i = 0; i < ${allocMb}; i++) {
      const b = Buffer.alloc(1024 * 1024, 0xaa);
      chunks.push(b);
    }
    setTimeout(() => console.log('survived', chunks.length), 2000);
  `;

  const childResult = await new Promise((resolve) => {
    const child = spawn(
      'systemd-run',
      [
        '--user',
        '--scope',
        '--quiet',
        '--slice=cairn-lanes.slice',
        `--property=MemoryMax=${scopeMemoryMax}`,
        '--property=MemorySwapMax=0',
        '--',
        process.execPath,
        '-e',
        hogCode,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('close', (code, signal) => {
      resolve({ code, signal, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });

  // Poll 3 more times after OOM to confirm prod stayed healthy.
  await new Promise((r) => setTimeout(r, 700));
  polling = false;
  await pollLoop;

  const pidsAfter = getProdPids();
  const allHealth200 = healthSamples.length > 0 && healthSamples.every((s) => s.ok);
  const hogKilled = childResult.code === 137 || childResult.signal === 'SIGKILL';
  const pidsUnchanged = Object.keys(pidsBefore).every((u) => pidsBefore[u] === pidsAfter[u]);

  return {
    ok: allHealth200 && hogKilled && pidsUnchanged,
    scopeMemoryMax,
    allocMb,
    hog: childResult,
    healthChecks: healthSamples.length,
    healthFailures: healthSamples.filter((s) => !s.ok).length,
    allHealth200,
    pidsBefore,
    pidsAfter,
    pidsUnchanged,
  };
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  runOomFaultTest()
    .then((res) => {
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exit(1);
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
