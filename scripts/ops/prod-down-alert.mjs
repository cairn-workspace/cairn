#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const DEFAULT_HEALTH_URL = 'http://gcloud-devbox.tailac09a9.ts.net:8787/health';
export const DEFAULT_DOWN_THRESHOLD_MS = 2 * 60_000;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_STATE_PATH = join(
  process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'),
  'cairn',
  'prod-down-alert.json',
);
export const DEFAULT_REPO = 'xiechimon/cairn';

export function readState(statePath) {
  if (!existsSync(statePath)) {
    return { downSinceMs: null, alertedAtMs: null, consecutiveFailures: 0, lastError: null };
  }
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    return {
      downSinceMs: typeof parsed.downSinceMs === 'number' ? parsed.downSinceMs : null,
      alertedAtMs: typeof parsed.alertedAtMs === 'number' ? parsed.alertedAtMs : null,
      consecutiveFailures:
        typeof parsed.consecutiveFailures === 'number' ? parsed.consecutiveFailures : 0,
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
    };
  } catch {
    return { downSinceMs: null, alertedAtMs: null, consecutiveFailures: 0, lastError: null };
  }
}

export function writeState(statePath, state) {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

export async function probeHealth(url, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, { signal: controller.signal });
    if (res.status === 200) {
      return { ok: true, status: 200, error: null };
    }
    return { ok: false, status: res.status, error: `HTTP ${res.status}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, status: null, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

export function sendOwnerAlert({
  title,
  body,
  repo = DEFAULT_REPO,
  ghBin = process.env.CAIRN_GH_BIN || 'gh',
  webhookUrl = process.env.CAIRN_ALERT_WEBHOOK_URL || '',
  execImpl = execFileSync,
  platform = process.platform,
}) {
  const channels = [];
  try {
    const out = String(
      execImpl(
        ghBin,
        [
          'issue',
          'create',
          '-R',
          repo,
          '--label',
          'auto:failure',
          '--title',
          title,
          '--body',
          body,
        ],
        { encoding: 'utf8', timeout: 20_000 },
      ),
    ).trim();
    channels.push({ channel: 'github', ok: true, detail: out });
  } catch (err) {
    channels.push({
      channel: 'github',
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  if (platform === 'darwin') {
    try {
      const safeTitle = title.replace(/["\\]/g, ' ').slice(0, 120);
      const safeMsg = body.split('\n')[0].replace(/["\\]/g, ' ').slice(0, 180);
      execImpl('osascript', ['-e', `display notification "${safeMsg}" with title "${safeTitle}"`], {
        encoding: 'utf8',
        timeout: 5_000,
      });
      channels.push({ channel: 'macos-notification', ok: true, detail: 'sent' });
    } catch (err) {
      channels.push({
        channel: 'macos-notification',
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (webhookUrl) {
    try {
      execImpl(
        'curl',
        [
          '-fsS',
          '-m',
          '10',
          '-H',
          'Content-Type: application/json',
          '-d',
          JSON.stringify({ text: `${title}\n${body}` }),
          webhookUrl,
        ],
        { encoding: 'utf8', timeout: 12_000 },
      );
      channels.push({ channel: 'webhook', ok: true, detail: 'sent' });
    } catch (err) {
      channels.push({
        channel: 'webhook',
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return channels;
}

export function isTailscaleHost(hostname) {
  if (!hostname) return false;
  const lower = hostname.toLowerCase();
  if (lower.endsWith('.ts.net')) return true;
  const m = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (!m) return false;
  const second = Number(m[1]);
  return second >= 64 && second <= 127;
}

export function probeTailscalePeer(
  url,
  {
    execImpl = execFileSync,
    tailscaleBin = process.env.CAIRN_TAILSCALE_BIN || '',
    tailscaleSocket = process.env.CAIRN_TAILSCALE_SOCKET || '/var/run/tailscaled.sock',
  } = {},
) {
  let hostname = '';
  try {
    hostname = new URL(url).hostname;
  } catch {
    return { reachable: null, detail: 'invalid-url' };
  }
  if (!isTailscaleHost(hostname)) {
    return { reachable: null, detail: 'non-tailscale-host' };
  }
  const candidates = tailscaleBin
    ? [tailscaleBin]
    : [
        '/usr/local/bin/tailscale',
        '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
        'tailscale',
      ];
  const bin = candidates.find((c) => c === 'tailscale' || existsSync(c)) || 'tailscale';
  const args = [];
  if (tailscaleSocket && existsSync(tailscaleSocket)) {
    args.push(`--socket=${tailscaleSocket}`);
  }
  args.push('ping', '-c', '1', '--timeout', '3s', hostname);
  try {
    const out = String(execImpl(bin, args, { encoding: 'utf8', timeout: 5_000 })).trim();
    const firstLine = out.split('\n')[0] || out;
    if (/pong from|is local Tailscale IP/i.test(out)) {
      return { reachable: true, detail: firstLine };
    }
    return { reachable: false, detail: firstLine || 'no-pong' };
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ENOENT') {
      return { reachable: null, detail: 'tailscale-cli-unavailable' };
    }
    const stdout = err && typeof err === 'object' && err.stdout ? String(err.stdout) : '';
    const stderr = err && typeof err === 'object' && err.stderr ? String(err.stderr) : '';
    const msg = err instanceof Error ? err.message : String(err);
    const combined = `${stdout}\n${stderr}\n${msg}`;
    if (/pong from|is local Tailscale IP/i.test(combined)) {
      const matchLine = combined
        .split('\n')
        .find((l) => /pong from|is local Tailscale IP/i.test(l));
      return { reachable: true, detail: (matchLine || 'pong').trim() };
    }
    return { reachable: false, detail: msg.split('\n')[0] || 'ping-failed' };
  }
}

export async function runCheck({
  url = DEFAULT_HEALTH_URL,
  statePath = DEFAULT_STATE_PATH,
  thresholdMs = DEFAULT_DOWN_THRESHOLD_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  nowMs = Date.now(),
  repo = DEFAULT_REPO,
  drill = false,
  fetchImpl = fetch,
  notifyImpl = sendOwnerAlert,
  probePeerImpl = probeTailscalePeer,
} = {}) {
  const prev = readState(statePath);
  const probe = drill
    ? { ok: false, status: null, error: 'drill-simulated-outage' }
    : await probeHealth(url, timeoutMs, fetchImpl);

  if (probe.ok) {
    const recoveredFromAlert = prev.alertedAtMs !== null;
    const next = { downSinceMs: null, alertedAtMs: null, consecutiveFailures: 0, lastError: null };
    writeState(statePath, next);
    return {
      status: 'up',
      diagnosis: 'up',
      recoveredFromAlert,
      probe,
      state: next,
      channels: [],
    };
  }

  const downSinceMs = drill ? nowMs - thresholdMs - 5_000 : (prev.downSinceMs ?? nowMs);
  const downForMs = Math.max(0, nowMs - downSinceMs);
  const consecutiveFailures = prev.consecutiveFailures + 1;
  const shouldAlert = downForMs >= thresholdMs && (drill || prev.alertedAtMs === null);

  let channels = [];
  let alertedAtMs = prev.alertedAtMs;
  let diagnosis = drill ? 'drill' : 'prod-down';
  if (shouldAlert) {
    const mins = (downForMs / 60_000).toFixed(1);
    const isConnRefused = /ECONNREFUSED/i.test(probe.error || '');
    const peerProbe = !drill && probe.status === null && !isConnRefused ? probePeerImpl(url) : null;
    const isTailscaleLinkDown = peerProbe?.reachable === false;
    if (isTailscaleLinkDown) {
      diagnosis = 'tailscale-link-down';
    }
    let hostname = url;
    try {
      hostname = new URL(url).hostname;
    } catch {
      hostname = url;
    }
    const prefix = drill
      ? '[prod-down][DRILL]'
      : isTailscaleLinkDown
        ? '[tailscale-link-down]'
        : '[prod-down]';
    const title = isTailscaleLinkDown
      ? `${prefix} Tailscale peer unreachable (${hostname}) for ${mins}m`
      : `${prefix} Cairn prod unreachable for ${mins}m`;
    const actionLine = drill
      ? 'Mode: s188 scheduled alert drill (safe to close).'
      : isTailscaleLinkDown
        ? `Diagnosis: Tailscale peer link to ${hostname} failed (${peerProbe.detail}). Prod cairn-server/cairn-proxy may still be healthy; check tailscaled / mihomo fake-ip-filter (+.ts.net, +.tailscale.com, +.tailscale.io) on Mac mini or DERP relay.`
        : 'Action: check tw-dev cairn-server / cairn-proxy.';
    const body = [
      `Target: ${url}`,
      `Down since: ${new Date(downSinceMs).toISOString()}`,
      `Duration: ${mins} minutes (${consecutiveFailures} consecutive failed checks)`,
      `Last error: ${probe.error}`,
      actionLine,
    ].join('\n');
    channels = notifyImpl({ title, body, repo });
    alertedAtMs = nowMs;
  }

  const next = {
    downSinceMs: drill ? prev.downSinceMs : downSinceMs,
    alertedAtMs: drill ? prev.alertedAtMs : alertedAtMs,
    consecutiveFailures: drill ? prev.consecutiveFailures : consecutiveFailures,
    lastError: drill ? prev.lastError : probe.error,
  };
  if (!drill) writeState(statePath, next);

  return {
    status: shouldAlert ? 'alerted' : 'down-pending',
    diagnosis,
    downForMs,
    probe,
    state: next,
    channels,
  };
}

function parseArgs(argv) {
  const opts = {
    url: process.env.CAIRN_PROD_HEALTH_URL || DEFAULT_HEALTH_URL,
    statePath: process.env.CAIRN_PROD_ALERT_STATE || DEFAULT_STATE_PATH,
    thresholdMs: DEFAULT_DOWN_THRESHOLD_MS,
    repo: DEFAULT_REPO,
    drill: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--drill') opts.drill = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--url') opts.url = argv[++i];
    else if (a === '--state') opts.statePath = argv[++i];
    else if (a === '--threshold-ms') opts.thresholdMs = Number(argv[++i]);
    else if (a === '--repo') opts.repo = argv[++i];
  }
  return opts;
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  const opts = parseArgs(process.argv.slice(2));
  runCheck(opts)
    .then((res) => {
      if (opts.json) console.log(JSON.stringify(res, null, 2));
      else console.log(`[prod-down-alert] status=${res.status} error=${res.probe.error ?? 'none'}`);
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
