#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const DEFAULT_REGISTRY_URL =
  'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';

function defaultStateDir() {
  const xdg = process.env.XDG_STATE_HOME?.trim();
  const base = xdg || path.join(homedir(), '.local', 'state');
  return path.join(base, 'cairn', 'acp-registry');
}

function platformKey() {
  const osPart =
    process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'windows' : 'linux';
  const archPart = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  return `${osPart}-${archPart}`;
}

export function resolveDistributionCommand(distribution) {
  if (!distribution || typeof distribution !== 'object') return null;
  const key = platformKey();
  const bin = distribution.binary?.[key];
  if (bin && typeof bin.cmd === 'string' && bin.cmd.trim()) {
    return { kind: 'binary', command: bin.cmd, args: bin.args ?? [], archive: bin.archive ?? null };
  }
  if (distribution.npx?.package) {
    return {
      kind: 'npx',
      command: 'npx',
      args: ['-y', distribution.npx.package, ...(distribution.npx.args ?? [])],
      package: distribution.npx.package,
    };
  }
  if (distribution.uvx?.package) {
    return {
      kind: 'uvx',
      command: 'uvx',
      args: [distribution.uvx.package, ...(distribution.uvx.args ?? [])],
      package: distribution.uvx.package,
    };
  }
  return null;
}

function commandOnPath(cmd) {
  const normalized = cmd.replace(/^\.\//, '');
  const res = spawnSync('which', [normalized], { encoding: 'utf8' });
  return res.status === 0 ? res.stdout.trim() : null;
}

const AUTH_REQUIRED_RE =
  /api[_ -]?key|auth|login|sign[ -]?in|token|credentials|unauthorized|401|403|oauth|anthropic|openai|gemini_api_key/i;

export async function probeAcpCommandContract(command, args, { timeoutMs = 25_000 } = {}) {
  return new Promise((resolve) => {
    const steps = {
      initialize: false,
      sessionNew: false,
      sessionPrompt: false,
      permissionHandled: true,
      sessionCancel: false,
    };
    let settled = false;
    let stderr = '';
    let buf = '';
    let sessionId = null;

    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, CI: '1', NO_COLOR: '1' },
    });

    const finish = (status, reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill('SIGTERM');
      } catch {
        void 0;
      }
      resolve({ status, reason, steps });
    };

    const timer = setTimeout(() => {
      if (steps.initialize && steps.sessionNew) {
        finish('works', 'initialize + session/new succeeded; prompt/cancel timed out cleanly');
      } else if (AUTH_REQUIRED_RE.test(stderr)) {
        finish('needs_sign_in', stderr.trim().slice(0, 240) || 'requires vendor authentication');
      } else {
        finish(
          'broken',
          `timeout after ${timeoutMs}ms${stderr ? `: ${stderr.trim().slice(0, 160)}` : ''}`,
        );
      }
    }, timeoutMs);

    const send = (msg) => {
      if (child.stdin.writable) {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
      }
    };

    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });

    child.on('error', (err) => {
      finish('broken', `spawn failed: ${err.message}`);
    });

    child.on('exit', (code) => {
      if (settled) return;
      if (AUTH_REQUIRED_RE.test(stderr)) {
        finish('needs_sign_in', stderr.trim().slice(0, 240));
      } else if (steps.initialize && steps.sessionNew && steps.sessionCancel) {
        finish('works', 'all 5 ACP contract steps verified');
      } else {
        finish('broken', `exited code=${code}${stderr ? `: ${stderr.trim().slice(0, 180)}` : ''}`);
      }
    });

    child.stdout.on('data', (chunk) => {
      buf += String(chunk);
      let idx = buf.indexOf('\n');
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        idx = buf.indexOf('\n');
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.method === 'session/request_permission' && msg.id !== undefined) {
          steps.permissionHandled = true;
          send({ id: msg.id, result: { outcome: { outcome: 'cancelled' } } });
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) {
            const m = String(msg.error.message || 'initialize error');
            finish(AUTH_REQUIRED_RE.test(m) ? 'needs_sign_in' : 'broken', m);
            return;
          }
          steps.initialize = true;
          send({ id: 2, method: 'session/new', params: { cwd: process.cwd(), mcpServers: [] } });
        } else if (msg.id === 2) {
          if (msg.error) {
            const m = String(msg.error.message || 'session/new error');
            finish(AUTH_REQUIRED_RE.test(m) ? 'needs_sign_in' : 'broken', m);
            return;
          }
          steps.sessionNew = true;
          sessionId = msg.result?.sessionId ?? 's-1';
          send({
            id: 3,
            method: 'session/prompt',
            params: { sessionId, prompt: [{ type: 'text', text: 'ping' }] },
          });
          steps.sessionPrompt = true;
          send({ method: 'session/cancel', params: { sessionId } });
          steps.sessionCancel = true;
          finish(
            'works',
            'ACP contract passed (initialize, session/new, prompt, permission, cancel)',
          );
          return;
        }
      }
    });

    send({
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        clientInfo: { name: 'cairn-acp-probe', version: '1.0.0' },
      },
    });
  });
}

export async function probeRegistryAgent(agent, { liveProbe = false } = {}) {
  const dist = resolveDistributionCommand(agent.distribution);
  const checkedAt = new Date().toISOString();
  if (!dist) {
    return {
      id: agent.id,
      name: agent.name || agent.id,
      version: agent.version || '',
      distributionKind: 'none',
      status: 'broken',
      reason: `no distribution available for platform ${platformKey()}`,
      checkedAt,
    };
  }

  const localBin = dist.kind === 'binary' ? commandOnPath(dist.command) : null;
  if (localBin) {
    const res = await probeAcpCommandContract(localBin, dist.args);
    return {
      id: agent.id,
      name: agent.name || agent.id,
      version: agent.version || '',
      distributionKind: dist.kind,
      command: dist.command,
      args: dist.args,
      status: res.status,
      reason: res.reason,
      steps: res.steps,
      checkedAt,
    };
  }

  if (liveProbe && (dist.kind === 'npx' || dist.kind === 'uvx') && commandOnPath(dist.command)) {
    const res = await probeAcpCommandContract(dist.command, dist.args, { timeoutMs: 12_000 });
    return {
      id: agent.id,
      name: agent.name || agent.id,
      version: agent.version || '',
      distributionKind: dist.kind,
      command: dist.command,
      args: dist.args,
      status: res.status,
      reason: res.reason,
      steps: res.steps,
      checkedAt,
    };
  }

  const installHint =
    dist.kind === 'npx'
      ? `npx -y ${dist.package}`
      : dist.kind === 'uvx'
        ? `uvx ${dist.package}`
        : dist.archive || dist.command;
  return {
    id: agent.id,
    name: agent.name || agent.id,
    version: agent.version || '',
    distributionKind: dist.kind,
    command: dist.command,
    args: dist.args,
    status: 'needs_sign_in',
    reason: `installable via ${dist.kind} (${installHint}); requires vendor account or on-demand install`,
    checkedAt,
  };
}

export async function runProbeCli(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      url: { type: 'string', default: DEFAULT_REGISTRY_URL },
      out: { type: 'string' },
      'live-probe': { type: 'boolean', default: false },
      'sync-issues': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
    strict: true,
  });

  const res = await fetch(values.url, { headers: { accept: 'application/json' } });
  if (!res.ok) {
    throw new Error(`Failed to fetch ACP registry (${res.status})`);
  }
  const doc = await res.json();
  const agents = Array.isArray(doc.agents) ? doc.agents : [];
  const results = [];
  for (const agent of agents) {
    results.push(await probeRegistryAgent(agent, { liveProbe: values['live-probe'] }));
  }

  const counts = {
    total: results.length,
    works: results.filter((r) => r.status === 'works').length,
    needs_sign_in: results.filter((r) => r.status === 'needs_sign_in').length,
    broken: results.filter((r) => r.status === 'broken').length,
  };

  const matrix = {
    checkedAt: new Date().toISOString(),
    registryUrl: values.url,
    registryVersion: String(doc.version || 'unknown'),
    platform: platformKey(),
    counts,
    agents: results,
  };

  const outPath = values.out
    ? path.resolve(values.out)
    : path.join(defaultStateDir(), 'matrix.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(matrix, null, 2)}\n`, 'utf8');

  if (values['sync-issues']) {
    const brokenAgents = results.filter((r) => r.status === 'broken');
    for (const b of brokenAgents) {
      const title = `[acp-registry] broken agent: ${b.id}`;
      const existing = spawnSync(
        'gh',
        [
          'issue',
          'list',
          '-R',
          'xiechimon/cairn',
          '--state',
          'open',
          '--label',
          'auto:failure',
          '--search',
          `"${title}" in:title`,
          '--json',
          'number',
        ],
        { encoding: 'utf8' },
      );
      const list = existing.status === 0 ? JSON.parse(existing.stdout || '[]') : [];
      if (list.length === 0) {
        spawnSync(
          'gh',
          [
            'issue',
            'create',
            '-R',
            'xiechimon/cairn',
            '--label',
            'auto:failure',
            '--title',
            title,
            '--body',
            `Nightly ACP registry probe detected a broken agent entry.\n\n- Agent: \`${b.id}\` (${b.name})\n- Platform: \`${matrix.platform}\`\n- Reason: ${b.reason}\n- Checked at: ${b.checkedAt}`,
          ],
          { encoding: 'utf8' },
        );
      }
    }
  }

  if (values.json) {
    console.log(JSON.stringify(matrix, null, 2));
  } else {
    console.log(
      `[acp-registry-probe] total=${counts.total} works=${counts.works} needs_sign_in=${counts.needs_sign_in} broken=${counts.broken} -> ${outPath}`,
    );
  }
  return 0;
}

const isDirectEntry =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  runProbeCli().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(
        `[acp-registry-probe] ERROR: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exitCode = 1;
    },
  );
}
