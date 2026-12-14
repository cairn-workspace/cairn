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
  // 1. Existing GitHub auto:failure channel (sends email/mobile push to owner).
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

  // 2. macOS local notification when running on Mac mini.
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

  // 3. Optional webhook if configured.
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
} = {}) {
  const prev = readState(statePath);
  const probe = drill
    ? { ok: false, status: null, error: 'drill-simulated-outage' }
    : await probeHealth(url, timeoutMs, fetchImpl);

  if (probe.ok) {
    const recoveredFromAlert = prev.alertedAtMs !== null;
    const next = { downSinceMs: null, alertedAtMs: null, consecutiveFailures: 0, lastError: null };
    writeState(statePath, next);
    return { status: 'up', recoveredFromAlert, probe, state: next, channels: [] };
  }

  const downSinceMs = drill ? nowMs - thresholdMs - 5_000 : (prev.downSinceMs ?? nowMs);
  const downForMs = Math.max(0, nowMs - downSinceMs);
  const consecutiveFailures = prev.consecutiveFailures + 1;
  const shouldAlert = downForMs >= thresholdMs && (drill || prev.alertedAtMs === null);

  let channels = [];
  let alertedAtMs = prev.alertedAtMs;
  if (shouldAlert) {
    const mins = (downForMs / 60_000).toFixed(1);
    const prefix = drill ? '[prod-down][DRILL]' : '[prod-down]';
    const title = `${prefix} Cairn prod unreachable for ${mins}m`;
    const body = [
      `Target: ${url}`,
      `Down since: ${new Date(downSinceMs).toISOString()}`,
      `Duration: ${mins} minutes (${consecutiveFailures} consecutive failed checks)`,
      `Last error: ${probe.error}`,
      drill
        ? 'Mode: s188 scheduled alert drill (safe to close).'
        : 'Action: check tw-dev cairn-server / cairn-proxy.',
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
