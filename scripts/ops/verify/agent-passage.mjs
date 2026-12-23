#!/usr/bin/env node

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { requireStack } from '../../../.agents/skills/verify-cairn/scripts/stack-record.mjs';
import {
  compareSemver,
  isValidSemver,
  parseAccessTokenContent,
} from '../deploy/hot-update-runner.mjs';

export { parseAccessTokenContent };

import { refuseIfOpsScriptsStale } from '../landing/stale-ops-guard.mjs';
import { probeDesktopReleaseLag } from '../release/desktop-release-lag.mjs';
import { RUNNER_PATHS } from '../release/runner-release-decide.mjs';
import { redactError, redactReport, redactSecrets } from '../security/secret-redaction.mjs';

export { redactReport } from '../security/secret-redaction.mjs';

export const COMMANDS = [
  'health',
  'coordinator-task',
  'computer-run',
  'chat-result',
  'top-journeys',
  'diagnose',
  'api',
  'browser-session',
  'chat-latency',
];

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const DEFAULT_LOCAL_RUN_DIR = join(REPO_ROOT, '.claude', 'verify-run');
const DEFAULT_PROD_SSH_HOST = 'tw-dev';
const DEFAULT_PROD_PORT = 8787;
const DEFAULT_TIMEOUT_MS = 90_000;
const POLL_INTERVAL_MS = 1_500;
const DEPLOY_POLL_MS = 60_000;
export const RUNNER_SELF_UPDATE_WINDOW_MS = 45 * 60_000;
export const RUNNER_RECLAIM_FAILURE_LIMIT = 20;
const DEFAULT_DEPLOY_WAIT_MS = 45 * 60_000;
const RUNNER_DISK_FLOOR_MB = 5120;

export function probeHostDiskFree(targetPath = REPO_ROOT, statfsImpl = statfsSync) {
  try {
    const st = statfsImpl(targetPath);
    const blockSize = Number(st.bsize ?? 4096);
    const availBlocks = Number(st.bavail ?? st.bfree ?? 0);
    const totalBlocks = Number(st.blocks ?? 0);
    const freeMb = Math.floor((availBlocks * blockSize) / (1024 * 1024));
    const totalMb = Math.floor((totalBlocks * blockSize) / (1024 * 1024));
    const freeGb = Number((freeMb / 1024).toFixed(1));
    const totalGb = Number((totalMb / 1024).toFixed(1));
    return {
      ok: freeMb >= RUNNER_DISK_FLOOR_MB,
      freeMb,
      totalMb,
      freeGb,
      totalGb,
      floorMb: RUNNER_DISK_FLOOR_MB,
    };
  } catch (error) {
    return {
      ok: true,
      freeMb: null,
      totalMb: null,
      freeGb: null,
      totalGb: null,
      floorMb: RUNNER_DISK_FLOOR_MB,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

const USAGE = `agent-passage: node scripts/ops/verify/agent-passage.mjs <command> [options]

Commands:
  health            Check server reachability, deploy SHA, runner SHA, Coordinator tools and runner connectivity
  coordinator-task  Verify creating a task from Coordinator (--live runs real Coordinator turn)
  computer-run      Verify target machine online+hubConnected, an OAR worker session run on it, and traceId
  chat-result       Verify completion/report message back in Coordinator chat and transcript
  top-journeys      Run health -> coordinator-task -> computer-run -> chat-result; diagnose on fail
  diagnose          Inspect failed todo/worker session rows, OTel traceId, Langfuse hint, and logs
  api               Call the target API with the owner credential injected on the server host
  browser-session   Open an authenticated target page in headless Chromium and screenshot it
                    (--script <file> runs a self-contained Playwright journey on that authenticated page)
  chat-latency      Send real chat turns from the composer and time the first visible reply

Options:
  --target <local|prod>   Target stack (default: local); prod accepts only health and api GET
  --expect-sha <sha>      Require deployed SHA to contain <sha> as an ancestor
  --wait-deploy           With health --expect-sha: re-check every 60s until <sha> is deployed, runners finish self-updating (PENDING) or
                          --timeout-ms passes (default 45 min); exit code is the final verdict
  --machine <name|id>     Target runner machine name or id
  --todo <id>             Todo id to inspect or drive
  --session <id>          OAR worker session id (a task's latestBuildId) to inspect or drive
  --thread <id>           Chief thread id to inspect
  --project <id>          Project id for task creation
  --out <dir>             Output directory for result.json and the browser screenshot
  --timeout-ms <ms>       Poll timeout in ms (default: 90000)
  --page <path>           Page path for browser-session (default: /app)
  --script <file>         Self-contained Playwright journey module for browser-session: it exports
                          default async ({ page, shot, log, origin }) and does its own goto
  --message <text>        Message typed by chat-latency on each turn
  --turns <n>             Turns for chat-latency (default: 3)
  --live                  Send real Coordinator/runner execution requests
  --own-stack             Spawn isolated local stack via launch.mjs and clean up on exit
  --real-mac-runner       Also boot an isolated local Mac daemon connected to the local stack
  --json [body]           Print redacted JSON report; for api, the value is the JSON request body
  --help, -h              Show help`;

const VALUE_FLAGS = new Set([
  '--target',
  '--expect-sha',
  '--machine',
  '--todo',
  '--session',
  '--thread',
  '--project',
  '--out',
  '--page',
  '--script',
  '--message',
  '--turns',
  '--timeout-ms',
]);

const BOOL_FLAGS = new Set([
  '--wait-deploy',
  '--live',
  '--own-stack',
  '--real-mac-runner',
  '--json',
  '--help',
  '-h',
]);

export function parseArgs(argv) {
  const opts = {
    command: undefined,
    target: 'local',
    expectSha: undefined,
    machine: undefined,
    todoId: undefined,
    sessionId: undefined,
    threadId: undefined,
    projectId: undefined,
    outDir: undefined,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    timeoutSet: false,
    waitDeploy: false,
    pagePath: '/app',
    script: undefined,
    message: undefined,
    turns: 3,
    method: undefined,
    requestPath: undefined,
    body: undefined,
    live: false,
    ownStack: false,
    realMacRunner: false,
    json: false,
    help: false,
  };

  const commandHint = argv.find(
    (token, index) => !token.startsWith('-') && !(index > 0 && VALUE_FLAGS.has(argv[index - 1])),
  );
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '--') continue;
    if (!raw.startsWith('-')) {
      positionals.push(raw);
      continue;
    }
    const eq = raw.indexOf('=');
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inlineValue = eq === -1 ? undefined : raw.slice(eq + 1);

    if (flag === '--json' && commandHint === 'api') {
      let value = inlineValue;
      if (value === undefined) {
        if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
          throw new Error('Option --json requires a JSON body for the api command');
        }
        value = argv[i + 1];
        i += 1;
      }
      opts.body = parseJsonBody(value);
      continue;
    }

    if (BOOL_FLAGS.has(flag)) {
      if (inlineValue !== undefined) {
        throw new Error(`Flag ${flag} does not take a value`);
      }
      if (flag === '--wait-deploy') opts.waitDeploy = true;
      else if (flag === '--live') opts.live = true;
      else if (flag === '--own-stack') opts.ownStack = true;
      else if (flag === '--real-mac-runner') opts.realMacRunner = true;
      else if (flag === '--json') opts.json = true;
      else opts.help = true;
      continue;
    }

    if (!VALUE_FLAGS.has(flag)) {
      throw new Error(`Unknown option: ${flag}`);
    }

    let value = inlineValue;
    if (value === undefined) {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        throw new Error(`Option ${flag} requires a value`);
      }
      value = argv[i + 1];
      i += 1;
    }

    switch (flag) {
      case '--target':
        if (value !== 'local' && value !== 'prod') {
          throw new Error(`Invalid --target ${value}; expected local or prod`);
        }
        opts.target = value;
        break;
      case '--expect-sha':
        opts.expectSha = value;
        break;
      case '--machine':
        opts.machine = value;
        break;
      case '--todo':
        opts.todoId = value;
        break;
      case '--session':
        opts.sessionId = value;
        break;
      case '--thread':
        opts.threadId = value;
        break;
      case '--project':
        opts.projectId = value;
        break;
      case '--out':
        opts.outDir = value;
        break;
      case '--page':
        if (!value.startsWith('/')) throw new Error(`Invalid --page ${value}; expected /path`);
        opts.pagePath = value;
        break;
      case '--script':
        opts.script = value;
        break;
      case '--message':
        opts.message = value;
        break;
      case '--turns': {
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10) {
          throw new Error(`Invalid --turns ${value}; expected 1..10`);
        }
        opts.turns = parsed;
        break;
      }
      case '--timeout-ms': {
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error(`Invalid --timeout-ms ${value}`);
        }
        opts.timeoutMs = Math.trunc(parsed);
        opts.timeoutSet = true;
        break;
      }
      default:
        break;
    }
  }

  const allowedPositionals = commandHint === 'api' ? 3 : 1;
  if (positionals.length > allowedPositionals) {
    throw new Error(`Unexpected arguments: ${positionals.slice(allowedPositionals).join(' ')}`);
  }
  opts.command = positionals[0];
  if (!opts.help) {
    if (!opts.command) {
      throw new Error(`Missing command; expected one of: ${COMMANDS.join(', ')}`);
    }
    if (!COMMANDS.includes(opts.command)) {
      throw new Error(`Unknown command: ${opts.command}; expected one of: ${COMMANDS.join(', ')}`);
    }
    if (opts.command === 'api') {
      opts.method = String(positionals[1] ?? '').toUpperCase();
      opts.requestPath = positionals[2];
      if (!/^[A-Z]+$/.test(opts.method)) {
        throw new Error('api requires a method: api <METHOD> <path>');
      }
      if (!opts.requestPath?.startsWith('/')) {
        throw new Error('api requires a path starting with /: api <METHOD> <path>');
      }
    }
    if (opts.realMacRunner && opts.target !== 'local') {
      throw new Error('--real-mac-runner requires --target local');
    }
    if (opts.target === 'prod' && !prodReadOnly(opts)) {
      throw new Error(
        `--target prod is read-only: only health and api GET reach the production server, which is a real user's environment. Run ${opts.command === 'api' ? `api ${opts.method}` : opts.command} on an isolated verify-cairn stack at the landed SHA (--target local --own-stack).`,
      );
    }
    if (opts.command === 'chat-latency') {
      if (typeof opts.message !== 'string' || opts.message.trim() === '') {
        throw new Error('chat-latency requires --message <text>');
      }
      if (typeof opts.projectId !== 'string' || opts.projectId === '') {
        throw new Error('chat-latency requires --project <projectId>');
      }
    }
  }
  return opts;
}

function parseJsonBody(raw) {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid --json body: ${redactSecrets(error?.message ?? error)}`);
  }
}

function deriveOtelId(bytes, ...parts) {
  return createHash('sha256')
    .update(JSON.stringify(parts))
    .digest('hex')
    .slice(0, bytes * 2);
}

export function otlpTraceIdOfBuild(buildId) {
  return deriveOtelId(16, 'trace', buildId);
}

export function langfuseObservationsPath(traceId) {
  return `/api/public/v2/observations?traceId=${encodeURIComponent(traceId)}&fields=core,basic,metadata,usage,model`;
}

export function redactString(text) {
  return redactSecrets(text);
}

function physicalPath(targetPath) {
  const parts = [];
  let head = resolve(targetPath);
  while (!existsSync(head) && dirname(head) !== head) {
    parts.unshift(basename(head));
    head = dirname(head);
  }
  try {
    head = realpathSync(head);
  } catch {}
  return join(head, ...parts);
}

export function assertSafeOutDir(outDir, repoRoot = REPO_ROOT) {
  if (!outDir) return null;
  const resolved = physicalPath(outDir);
  const forbidden = physicalPath(join(repoRoot, 'docs', 'verify'));
  if (resolved === forbidden || resolved.startsWith(`${forbidden}${sep}`)) {
    throw new Error(`Refusing to write evidence inside ${forbidden}; choose another --out dir`);
  }
  return resolved;
}

export function isGitAncestor(
  ancestorSha,
  descendantSha,
  repoRoot = REPO_ROOT,
  exec = execFileSync,
) {
  if (!ancestorSha || !descendantSha) return false;
  if (descendantSha === ancestorSha || descendantSha.startsWith(ancestorSha)) return true;
  try {
    exec('git', ['-C', repoRoot, 'merge-base', '--is-ancestor', ancestorSha, descendantSha], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return true;
  } catch {
    return false;
  }
}

export function gitChangedPaths(from, to, repoRoot = REPO_ROOT, exec = execFileSync) {
  if (!from || !to) return null;
  try {
    const output = exec(
      'git',
      ['-C', repoRoot, 'diff', '--no-renames', '--name-only', from, to, '--', ...RUNNER_PATHS],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    return output.split(/\r?\n/).filter((line) => line.length > 0);
  } catch {
    return null;
  }
}

function runnerReleaseAgeMs(publishedAt, now) {
  const published = typeof publishedAt === 'string' ? Date.parse(publishedAt) : Number.NaN;
  return Number.isFinite(published) ? Math.max(0, now - published) : null;
}

function runnerLagLabel(ageMs) {
  return ageMs === null ? '' : ` behind latestRelease for ${Math.floor(ageMs / 60_000)} min`;
}

function compareRunnerVersions(left, right) {
  if (!isValidSemver(left) || !isValidSemver(right)) return null;
  return compareSemver(left, right);
}

export function evaluateDeployAlignment({
  target,
  expectSha = null,
  deploySha = null,
  deployRecordSha = null,
  versionCommit = null,
  machines = [],
  machinesStatus = 200,
  machinesOk = true,
  localHeadSha = null,
  runnerLatest = null,
  now = Date.now(),
  isAncestor = (anc, desc) => isGitAncestor(anc, desc),
  changedPaths = (from, to) => gitChangedPaths(from, to),
}) {
  const checks = [];
  const errors = [];

  const effectiveSha = deploySha ?? deployRecordSha ?? (target === 'local' ? localHeadSha : null);

  if (target === 'prod') {
    const hasDeploySha = typeof deploySha === 'string' && deploySha.length > 0;
    checks.push({
      id: 'prod-deploy-sha',
      ok: hasDeploySha,
      detail: hasDeploySha ? deploySha : 'missing DEPLOYED_SHA',
    });
    if (!hasDeploySha) errors.push('Production DEPLOYED_SHA is missing');

    if (hasDeploySha && typeof deployRecordSha === 'string' && deployRecordSha.length > 0) {
      const recordMatches = deployRecordSha === deploySha;
      checks.push({
        id: 'deploy-record-match',
        ok: recordMatches,
        detail: `${deployRecordSha} vs ${deploySha}`,
      });
      if (!recordMatches) {
        errors.push(`deploy.json sha ${deployRecordSha} does not match DEPLOYED_SHA ${deploySha}`);
      }
    }

    if (!machinesOk) {
      const detail = `machines list unavailable (status=${machinesStatus})`;
      checks.push({
        id: 'runner-sha-match',
        ok: false,
        detail,
      });
      errors.push(detail);
    } else {
      const runnerEntries = machines.map((machine, index) => {
        const name =
          typeof machine?.name === 'string' && machine.name.length > 0
            ? machine.name
            : (machine?.id ?? `runner-${index + 1}`);
        const release =
          typeof machine?.capabilities?.runnerReleaseVersion === 'string' &&
          machine.capabilities.runnerReleaseVersion.length > 0
            ? machine.capabilities.runnerReleaseVersion
            : 'missing release';
        const stampedSha = /\.g([0-9a-f]{7,40})$/.exec(release)?.[1] ?? null;
        const manifestSha =
          !stampedSha &&
          runnerLatest?.version === release &&
          typeof runnerLatest?.sha === 'string' &&
          /^[0-9a-f]{7,40}$/i.test(runnerLatest.sha)
            ? runnerLatest.sha
            : null;
        const stampSha = stampedSha ?? manifestSha;
        const online = machine?.online === true;
        const releaseBehindLatest =
          runnerLatest?.version && release !== 'missing release'
            ? compareRunnerVersions(release, runnerLatest.version) === -1
            : false;
        const lagMs = runnerReleaseAgeMs(runnerLatest?.publishedAt, now);
        const catchingUp =
          releaseBehindLatest && lagMs !== null && lagMs < RUNNER_SELF_UPDATE_WINDOW_MS;
        let ok = true;
        let failureNote = null;
        if (online) {
          if (!stampSha) {
            ok = false;
            failureNote = 'no release stamp';
          } else {
            const prefixMatch = Boolean(
              hasDeploySha && (deploySha.startsWith(stampSha) || stampSha.startsWith(deploySha)),
            );
            const runnerAhead = Boolean(
              !prefixMatch && hasDeploySha && isAncestor(deploySha, stampSha),
            );
            const matchesExpect = Boolean(
              !prefixMatch &&
                !runnerAhead &&
                expectSha &&
                (expectSha.startsWith(stampSha) ||
                  stampSha.startsWith(expectSha) ||
                  isAncestor(expectSha, stampSha)),
            );
            let runnerInputsUnchanged = false;
            if (!prefixMatch && !runnerAhead && !matchesExpect && isAncestor(stampSha, deploySha)) {
              const paths = changedPaths(stampSha, deploySha);
              if (Array.isArray(paths)) {
                const firstRunnerPath = paths[0];
                if (firstRunnerPath) {
                  failureNote = `${firstRunnerPath} changed since runner build`;
                } else {
                  runnerInputsUnchanged = true;
                }
              }
            }
            ok = prefixMatch || runnerAhead || matchesExpect || runnerInputsUnchanged;
          }
        }
        const pending = online && !ok && catchingUp;
        if (online && !ok && releaseBehindLatest && !catchingUp) {
          failureNote = `${failureNote ? `${failureNote}; ` : ''}${runnerLagLabel(lagMs).trim()}`;
        }
        return { name, release, online, ok: ok || pending, pending, failureNote };
      });
      const onlineEntries = runnerEntries.filter((entry) => entry.online);
      const failingEntries = onlineEntries.filter((entry) => !entry.ok);
      const pendingEntries = onlineEntries.filter((entry) => entry.pending);
      const runnerMatches = failingEntries.length === 0;
      const entryDetails = runnerEntries.map((entry) => {
        const verdict = entry.pending ? 'PENDING' : entry.online && !entry.ok ? 'FAIL' : 'ok';
        const note = entry.failureNote
          ? ` (${entry.failureNote})`
          : entry.online
            ? ''
            : ' (offline)';
        return `${entry.name}=${entry.release} ${verdict}${note}`;
      });
      checks.push({
        id: 'runner-sha-match',
        ok: runnerMatches,
        ...(pendingEntries.length > 0 ? { pending: true } : {}),
        detail:
          runnerEntries.length === 0
            ? 'no online runners'
            : `${onlineEntries.length === 0 ? 'no online runners; ' : ''}${entryDetails.join(', ')}; deployed=${deploySha ?? 'missing'}`,
      });
      if (failingEntries.length > 0) {
        errors.push(
          failingEntries
            .map(
              (entry) =>
                `runner ${entry.name} runs ${entry.release}${entry.failureNote ? ` (${entry.failureNote})` : ''}, does not contain deployed SHA ${deploySha ?? 'missing'}`,
            )
            .join('; '),
        );
      }

      const harnessDriftFailures = [];
      for (const machine of machines) {
        if (machine?.online !== true) continue;
        const name =
          typeof machine?.name === 'string' && machine.name.length > 0
            ? machine.name
            : (machine?.id ?? 'runner');
        const driftList = Array.isArray(machine?.harnessDrift) ? machine.harnessDrift : [];
        for (const item of driftList) {
          if (item?.status && item.status !== 'matched') {
            harnessDriftFailures.push(
              `${name}:${item.runtime} desired=${item.desiredVersion} reported=${item.reportedVersion ?? 'missing'} (${item.status})`,
            );
          }
        }
      }
      checks.push({
        id: 'harness-version-drift',
        ok: harnessDriftFailures.length === 0,
        detail:
          harnessDriftFailures.length === 0
            ? 'all online runners match server desired harness versions'
            : harnessDriftFailures.join('; '),
      });
      if (harnessDriftFailures.length > 0) {
        errors.push(`harness version drift detected: ${harnessDriftFailures.join('; ')}`);
      }
    }
  }

  if (effectiveSha && typeof versionCommit === 'string' && versionCommit.length > 0) {
    const commitMatches =
      effectiveSha.startsWith(versionCommit) || versionCommit.startsWith(effectiveSha);
    checks.push({
      id: 'server-version-commit',
      ok: commitMatches,
      detail: `version.commit=${versionCommit} sha=${effectiveSha.slice(0, 12)}`,
    });
    if (!commitMatches) {
      errors.push(
        `/api/server/version commit ${versionCommit} does not match ${effectiveSha.slice(0, 12)}`,
      );
    }
  }

  if (expectSha) {
    const ancestorOk = Boolean(effectiveSha && isAncestor(expectSha, effectiveSha));
    checks.push({
      id: 'expect-sha-ancestor',
      ok: ancestorOk,
      detail: `${expectSha} <= ${effectiveSha ?? 'missing'}`,
    });
    if (!ancestorOk) {
      errors.push(
        `Expected SHA ${expectSha} is not an ancestor of deployed SHA ${effectiveSha ?? 'missing'}`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    effectiveSha,
    checks,
    errors,
  };
}

export function evaluateHealth({
  target,
  userMe,
  teams,
  diagnostics,
  machines = [],
  deployAlignment,
  realMacRunner = false,
  runnerFloor = { protocol: 0, latestRelease: null, latestPublishedAt: null },
  hostDisk = null,
  desktopLag = [],
  now = Date.now(),
}) {
  const checks = [];
  const errors = [];

  const userOk = Boolean(
    userMe &&
      userMe.status === 200 &&
      typeof userMe.data?.displayName === 'string' &&
      userMe.data.displayName.trim().length > 0,
  );
  checks.push({
    id: 'server-user-me',
    ok: userOk,
    detail: `status=${userMe?.status ?? 'none'}`,
  });
  if (!userOk) errors.push(`Server /api/user/me failed (status=${userMe?.status ?? 'none'})`);

  const teamList = Array.isArray(teams?.data) ? teams.data : [];
  const teamId = teamList[0]?.id ?? null;
  const teamsOk = teams?.status === 200 && teamId !== null;
  checks.push({
    id: 'teams-present',
    ok: teamsOk,
    detail: `status=${teams?.status ?? 'none'} count=${teamList.length}`,
  });
  if (!teamsOk)
    errors.push(`No team available from /api/teams (status=${teams?.status ?? 'none'})`);

  if (deployAlignment) {
    checks.push(...deployAlignment.checks);
    errors.push(...deployAlignment.errors);
  }

  for (const lag of desktopLag) {
    checks.push(lag);
    if (!lag.ok) errors.push(`Desktop release stalled: ${lag.detail}`);
  }

  if (hostDisk !== null && hostDisk.freeMb !== null) {
    checks.push({
      id: 'host-disk-free',
      ok: hostDisk.ok,
      detail: `free=${hostDisk.freeGb}GB (${hostDisk.freeMb}MB) total=${hostDisk.totalGb}GB floor=${hostDisk.floorMb}MB`,
    });
    if (!hostDisk.ok) {
      errors.push(
        `Host free disk ${hostDisk.freeMb} MB is below runner floor ${hostDisk.floorMb} MB`,
      );
    }
  }

  if (runnerFloor.protocol === null) {
    const detail = 'deployed protocol floor could not be read';
    checks.push({ id: 'runner-floor-readable', ok: false, detail });
    errors.push(`Runner protocol floor unreadable: ${detail}`);
  }

  for (const machine of machines) {
    if (machine?.capabilities == null) continue;
    const machineName = machine.name ?? machine.id ?? 'unknown';
    const protocol = machine.capabilities.runnerProtocolVersion ?? 0;
    const release = machine.capabilities.runnerReleaseVersion ?? null;
    const releaseComparison =
      runnerFloor.latestRelease === null
        ? null
        : compareRunnerVersions(release, runnerFloor.latestRelease);
    const floorProtocol = runnerFloor.protocol;
    const floorReadable = typeof floorProtocol === 'number';
    const protocolShort = floorReadable && protocol < floorProtocol;
    const releaseBehind =
      runnerFloor.latestRelease !== null &&
      (release === null || releaseComparison === null || releaseComparison < 0);
    const offline = machine.online === false;
    const stale = !offline && (protocolShort || releaseBehind);
    const lagMs = runnerReleaseAgeMs(runnerFloor.latestPublishedAt, now);
    const catchingUp =
      stale && releaseBehind && lagMs !== null && lagMs < RUNNER_SELF_UPDATE_WINDOW_MS;
    const baseDetail = `protocol=${protocol} release=${release ?? 'missing'} floor protocol=${floorReadable ? floorProtocol : 'unknown'} latestRelease=${runnerFloor.latestRelease ?? 'unknown'}`;
    const lagNote = stale && releaseBehind ? runnerLagLabel(lagMs) : '';
    const floorNote =
      stale && protocolShort && !releaseBehind
        ? `; published runner release ${runnerFloor.latestRelease} does not reach floor protocol ${floorProtocol}`
        : '';
    const detail = catchingUp
      ? `PENDING self-update (release published ${Math.floor(lagMs / 60_000)} min ago, window ${RUNNER_SELF_UPDATE_WINDOW_MS / 60_000} min): ${baseDetail}`
      : `${baseDetail}${lagNote}${floorNote}${offline ? ' (offline)' : ''}`;
    checks.push({
      id: `runner-current:${machineName}`,
      ok: !stale || catchingUp,
      ...(catchingUp ? { pending: true } : {}),
      detail,
    });
    if (stale && !catchingUp) {
      errors.push(`Runner stale on ${machineName}: ${detail}`);
    }

    const autoUpdate = machine.capabilities.runnerAutoUpdate;
    if (autoUpdate && machine.online !== false) {
      const cannotConverge =
        autoUpdate.supported !== true ||
        autoUpdate.state === 'unsupported' ||
        autoUpdate.state === 'rolled-back' ||
        autoUpdate.state === 'failed';
      const parts = [
        `state=${autoUpdate.state ?? 'unknown'}`,
        `supported=${autoUpdate.supported === true}`,
      ];
      if (autoUpdate.reason) parts.push(`reason=${autoUpdate.reason}`);
      if (autoUpdate.failedVersion) parts.push(`failedVersion=${autoUpdate.failedVersion}`);
      if (autoUpdate.restoredVersion) parts.push(`restoredVersion=${autoUpdate.restoredVersion}`);
      const autoDetail = parts.join(' ');
      checks.push({
        id: `runner-self-update:${machineName}`,
        ok: !cannotConverge,
        detail: autoDetail,
      });
      if (cannotConverge) {
        errors.push(`Runner ${machineName} cannot self-update: ${autoDetail}`);
      }
    }

    const reclaimFailures = machine.capabilities.workspaceDisk?.reclaimFailures ?? 0;
    if (reclaimFailures > 0) {
      const reclaimOk = reclaimFailures < RUNNER_RECLAIM_FAILURE_LIMIT;
      checks.push({
        id: `runner-reclaim:${machineName}`,
        ok: reclaimOk,
        detail: `${reclaimFailures} consecutive failed workspace reclaim sweeps (limit ${RUNNER_RECLAIM_FAILURE_LIMIT})`,
      });
      if (!reclaimOk) {
        errors.push(
          `Runner ${machineName} cannot release finished workspaces: ${reclaimFailures} consecutive reclaim sweeps failed`,
        );
      }
    }
  }

  const diagStatus = diagnostics?.status ?? 'none';
  const diagData = diagnostics?.data ?? null;
  const diagOk = diagStatus === 200 && diagData !== null && typeof diagData === 'object';
  checks.push({
    id: 'chief-diagnostics-endpoint',
    ok: diagOk,
    detail: `status=${diagStatus}`,
  });
  if (!diagOk) {
    errors.push(`GET /api/teams/:id/chief/diagnostics failed (status=${diagStatus})`);
  }

  const coord = diagData?.coordinator ?? null;
  const coreToolsPresent = coord?.coreToolsPresent === true;
  const missingCore = Array.isArray(coord?.missingCoreTools) ? coord.missingCoreTools : [];
  checks.push({
    id: 'coordinator-core-tools',
    ok: coreToolsPresent,
    detail: coreToolsPresent
      ? `offered=${coord?.offeredToolCount ?? 0}`
      : `missing=${missingCore.join(',') || 'unknown'}`,
  });
  if (!coreToolsPresent) {
    errors.push(
      `Coordinator core tools missing: ${missingCore.join(', ') || 'diagnostics did not report coreToolsPresent=true'}`,
    );
  }

  const diagMachines = Array.isArray(diagData?.machines) ? diagData.machines : [];
  const mergedMachines = diagMachines.map((dm) => {
    const apiMachine = machines.find((m) => m.id === dm.id);
    return {
      ...dm,
      online: dm.online ?? apiMachine?.online ?? false,
    };
  });
  const localMachines = mergedMachines.filter(
    (m) => m.kind === 'local' && (m.latestCliVersion !== null || m.online === true),
  );
  if (localMachines.length > 0) {
    const connectedLocals = localMachines.filter(
      (m) => m.online === true && m.hubConnected === true,
    );
    const hubOk = connectedLocals.length > 0;
    checks.push({
      id: 'local-mac-hub-connected',
      ok: hubOk,
      detail: `${connectedLocals.length}/${localMachines.length} local machine(s) connected`,
    });
    if (!hubOk) {
      const disconnected = localMachines
        .filter((m) => !m.online || !m.hubConnected)
        .map((m) => `${m.name}(online=${m.online},hubConnected=${m.hubConnected})`);
      errors.push(`local runner disconnected: ${disconnected.join(', ')}`);
    }
  } else {
    checks.push({
      id: 'local-mac-hub-connected',
      ok: true,
      detail: 'no enrolled local Mac machine on team',
    });
  }

  const onlineMachines = mergedMachines.filter((m) => m.online === true && m.hubConnected === true);
  if (realMacRunner) {
    const runnerOk = onlineMachines.length > 0;
    checks.push({
      id: 'real-mac-runner-online',
      ok: runnerOk,
      detail: runnerOk
        ? onlineMachines.map((m) => `${m.name}(${m.id})`).join(', ')
        : 'no online+hubConnected runner on isolated stack',
    });
    if (!runnerOk) {
      errors.push('Real Mac runner failed to connect to isolated stack');
    }
  }

  return {
    ok: errors.length === 0,
    pending: checks.some((c) => c.pending === true),
    target,
    teamId,
    checks,
    errors,
    localMachines,
    onlineMachines,
    coordinator: coord,
  };
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function buildRemoteHttpScript() {
  return `
import json, os, sys, urllib.error, urllib.request
req = json.load(sys.stdin)
token_file = os.path.expanduser('~/.cairn-server/token')
token = ''
try:
    raw = open(token_file, encoding='utf-8').read()
    bare = None
    for raw_line in raw.splitlines():
        line = raw_line.strip()
        if not line or line.startswith('#') or line.startswith(';'):
            continue
        if '=' not in line:
            if bare is None:
                bare = line
            continue
        k, v = line.split('=', 1)
        if k.strip() != 'CAIRN_TOKEN':
            continue
        val = v.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
            val = val[1:-1]
        token = val
        break
    if not token and bare:
        token = bare
except Exception:
    pass
headers = {}
if token:
    headers['Authorization'] = 'Bearer ' + token
body_bytes = None
if 'body' in req and req['body'] is not None:
    headers['Content-Type'] = 'application/json'
    body_bytes = json.dumps(req['body']).encode('utf-8')
url = 'http://127.0.0.1:' + str(req['port']) + req['path']
timeout_s = max(1.0, float(req.get('timeoutMs') or 15000) / 1000.0)
http_req = urllib.request.Request(url, data=body_bytes, headers=headers, method=req['method'])
try:
    with urllib.request.urlopen(http_req, timeout=timeout_s) as resp:
        text = resp.read().decode('utf-8', errors='replace')
        data = None
        try:
            data = json.loads(text)
        except Exception:
            pass
        print(json.dumps({'status': resp.status, 'data': data, 'text': text}))
except urllib.error.HTTPError as err:
    text = err.read().decode('utf-8', errors='replace')
    data = None
    try:
        data = json.loads(text)
    except Exception:
        pass
    print(json.dumps({'status': err.code, 'data': data, 'text': text}))
except Exception as exc:
    print(json.dumps({'status': 0, 'data': None, 'text': str(exc)}))
`.trim();
}

function buildRemoteDbScript() {
  return `
import json, os, sqlite3, sys
payload = json.load(sys.stdin)
db_path = os.path.expanduser('~/.cairn-server/server/server.db')
if not os.path.exists(db_path):
    print(json.dumps({"ok": False, "error": "server.db missing", "rows": []}))
    sys.exit(0)
conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
conn.row_factory = sqlite3.Row
try:
    cur = conn.execute(payload["sql"], payload.get("params") or [])
    rows = [dict(r) for r in cur.fetchall()]
    print(json.dumps({"ok": True, "rows": rows}))
except Exception as exc:
    print(json.dumps({"ok": False, "error": str(exc), "rows": []}))
finally:
    conn.close()
`.trim();
}

function buildRemoteDeployScript() {
  return `
import json, os
home = os.path.expanduser('~')
def read_trim(p):
    try:
        v = open(p, encoding='utf-8').read().strip()
        return v or None
    except Exception:
        return None
def read_json(p):
    try:
        return json.load(open(p, encoding='utf-8'))
    except Exception:
        return None
print(json.dumps({
    'deployedShaFile': read_trim(os.path.join(home, 'cairn-server', 'DEPLOYED_SHA')),
    'deployJson': read_json(os.path.join(home, '.cairn-server', 'server', 'deploy.json')),
}))
`.trim();
}

function buildRemoteTailScript(lines) {
  return `
import json, os, subprocess
home = os.path.expanduser('~')
limit = ${Number(lines)}
def journal(unit):
    try:
        out = subprocess.check_output(
            ['journalctl', '--user', '-u', unit, '-n', str(limit), '--no-pager', '-o', 'cat'],
            text=True,
            stderr=subprocess.DEVNULL,
        ).strip()
        return out or None
    except Exception:
        return None
def tail(p):
    try:
        raw = open(p, encoding='utf-8', errors='replace').read().strip()
        if not raw:
            return ''
        return '\\n'.join(raw.splitlines()[-limit:])
    except Exception:
        return None
print(json.dumps({
    'serverErr': tail(os.path.join(home, '.cairn-server', 'launchd-server.err.log')) or journal('cairn-server.service'),
    'serverOut': tail(os.path.join(home, '.cairn-server', 'launchd-server.out.log')),
    'daemonLog': tail(os.path.join(home, '.cairn', 'daemon.log')) or tail(os.path.join(home, 'Library', 'Application Support', '@cairn', 'desktop', 'runner', 'daemon.log')),
}))
`.trim();
}

export function buildBrowserSessionScript({
  origin,
  pagePath = '/app',
  viewport = { width: 1440, height: 732 },
  timeoutMs = 45_000,
  scriptSource = null,
}) {
  const config = JSON.stringify({
    origin,
    pagePath,
    viewport,
    timeoutMs,
    scriptSource,
    gateText: '登录 Cairn',
  });
  return `
import { chromium } from '@playwright/test';

const cfg = ${config};

const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({
    viewport: cfg.viewport,
    colorScheme: 'dark',
    locale: 'zh-CN',
  });
  const page = await context.newPage();
  const shots = {};
  const shot = async (name) => {
    shots[name] = (await page.screenshot({ type: 'png' })).toString('base64');
    return name;
  };
  const logs = [];
  let pageStatus = 0;
  if (cfg.scriptSource === null) {
    const response = await page.goto(cfg.origin + cfg.pagePath, {
      waitUntil: 'domcontentloaded',
      timeout: cfg.timeoutMs,
    });
    pageStatus = response?.status() ?? 0;
    await page.waitForTimeout(1500);
  } else {
    const journey = await import(
      'data:text/javascript;charset=utf-8;base64,' +
        Buffer.from(cfg.scriptSource, 'utf8').toString('base64')
    );
    await journey.default({ page, shot, log: (line) => logs.push(String(line)), origin: cfg.origin });
  }
  const visible = await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 600));
  const image = await page.screenshot({ type: 'png' });
  console.log(JSON.stringify({
    ok: true,
    pageStatus,
    url: page.url(),
    title: await page.title(),
    gateVisible: visible.includes(cfg.gateText) || /sign in to cairn/i.test(visible),
    logs,
    shots,
    screenshotBase64: image.toString('base64'),
  }));
} finally {
  await browser.close();
}
`.trim();
}

export function buildChatLatencyScript({
  origin,
  pagePath,
  projectId,
  viewport = { width: 1440, height: 732 },
  timeoutMs = 60_000,
  turns = 3,
  message,
}) {
  const config = JSON.stringify({
    origin,
    pagePath,
    projectId,
    viewport,
    timeoutMs,
    turns,
    message,
    gateText: '登录 Cairn',
  });
  return `
import { chromium } from '@playwright/test';
const cfg = ${config};
const ACK = /^(?:收到，我来处理|收到你这条|我先核对|On it —|Got it —|Let me check)/;

const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({
    viewport: cfg.viewport,
    colorScheme: 'dark',
    locale: 'zh-CN',
  });
  const page = await context.newPage();
  const posted = [];
  page.on('request', (request) => {
    const url = request.url();
    if (request.method() !== 'POST') return;
    if (!url.includes('/api/conversations/') || !url.endsWith('/messages')) return;
    const id = /\\/api\\/conversations\\/([^/]+)\\/messages/.exec(url)?.[1] ?? null;
    let body = null;
    try {
      body = request.postDataJSON();
    } catch {}
    posted.push({ id, at: Date.now(), body });
  });
  const response = await page.goto(cfg.origin + cfg.pagePath, {
    waitUntil: 'domcontentloaded',
    timeout: cfg.timeoutMs,
  });
  const input = page.locator('[data-testid=chief-composer-input]');
  await input.waitFor({ state: 'visible', timeout: cfg.timeoutMs });
  await page.waitForTimeout(1200);
  const replies = () =>
    page.$$eval('[data-testid=chief-reply]', (nodes) =>
      nodes.map((node) => (node.textContent ?? '').trim()),
    );
  const waitIdle = async () => {
    const deadline = Date.now() + cfg.timeoutMs;
    while (Date.now() < deadline) {
      const active = await page.locator('[data-testid=chief-composer-block][data-turn=active]').count();
      const sending = await page.locator('[data-testid=chief-msg-sending]').count();
      if (active === 0 && sending === 0) {
        await page.waitForTimeout(350);
        if (
          (await page.locator('[data-testid=chief-composer-block][data-turn=active]').count()) === 0 &&
          (await page.locator('[data-testid=chief-msg-sending]').count()) === 0
        )
          return true;
        continue;
      }
      await page.waitForTimeout(80);
    }
    return false;
  };
  const results = [];
  for (let turn = 1; turn <= cfg.turns; turn++) {
    const idle = await waitIdle();
    const before = await replies();
    const t0 = Date.now();
    await input.click();
    await input.fill(cfg.message);
    await input.press('Enter');
    let userRowMs = null;
    let firstReplyMs = null;
    let ackMs = null;
    let firstModelTextMs = null;
    let firstReplyText = '';
    let firstModelText = '';
    let screenshotBase64 = null;
    const deadline = t0 + cfg.timeoutMs;
    while (Date.now() < deadline) {
      const now = Date.now();
      if (userRowMs === null) {
        const seen = await page.locator('[data-testid=chief-msg]').allInnerTexts();
        const snippet = cfg.message.slice(0, 8);
        if (seen.some((text) => text.includes(snippet))) userRowMs = now - t0;
      }
      const current = await replies();
      const added = current.slice(before.length);
      if (firstReplyMs === null && added.length > 0 && added[0] !== '') {
        firstReplyMs = now - t0;
        firstReplyText = added[0];
        if (ACK.test(firstReplyText)) ackMs = firstReplyMs;
      }
      const snippet = cfg.message.slice(0, 8);
      const model = added.find(
        (text) => text !== '' && !ACK.test(text) && !text.includes(snippet),
      );
      if (model !== undefined) {
        firstModelTextMs = now - t0;
        firstModelText = model;
        if (screenshotBase64 === null) {
          screenshotBase64 = (await page.screenshot({ type: 'png' })).toString('base64');
        }
        break;
      }
      await page.waitForTimeout(40);
    }
    const request = posted.at(-1) ?? null;
    results.push({
      turn,
      at: new Date(t0).toISOString(),
      idleBefore: idle,
      userRowMs,
      firstReplyMs,
      ackMs,
      firstModelTextMs,
      firstReplyText: firstReplyText.slice(0, 160),
      firstModelText: firstModelText.slice(0, 240),
      conversationId: request?.id ?? null,
      screenshotBase64,
    });
    await page.waitForTimeout(900);
  }
  const visible = await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 600));
  console.log(JSON.stringify({
    ok: true,
    pageStatus: response?.status() ?? 0,
    url: page.url(),
    title: await page.title(),
    gateVisible: visible.includes(cfg.gateText) || /sign in to cairn/i.test(visible),
    turns: results,
    requests: posted.map((entry) => ({
      id: entry.id,
      at: new Date(entry.at).toISOString(),
      content: entry.body?.content ?? null,
    })),
  }));
} finally {
  await browser.close();
}
`.trim();
}

export function parseBrowserSessionOutput(raw) {
  const lines = String(raw ?? '')
    .trim()
    .split('\n')
    .filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const parsed = JSON.parse(lines[index]);
      if (parsed !== null && typeof parsed === 'object') return parsed;
    } catch {}
  }
  throw new Error(
    `browser session returned no JSON result: ${redactSecrets(String(raw).slice(0, 400))}`,
  );
}

function runLocalNodeScript(script, cwd, spawnFn) {
  const res = spawnFn(process.execPath, ['--input-type=module', '-'], {
    cwd,
    input: script,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) throw redactError(res.error);
  if (res.status !== 0) {
    throw new Error(
      `browser session failed (${res.status}): ${redactSecrets((res.stderr || res.stdout || '').trim().slice(-800))}`,
    );
  }
  return res.stdout;
}

export function isProdLocalHost(env = process.env, host = hostname()) {
  if (env.AGENT_PASSAGE_PROD_LOCAL === '1') return true;
  const shortHost = host.split('.')[0]?.toLowerCase() ?? '';
  const targetHost = (env.AGENT_PASSAGE_SSH_HOST ?? DEFAULT_PROD_SSH_HOST).toLowerCase();
  return shortHost !== '' && shortHost === targetHost;
}

export function formatRemoteSshCommand(cmd, args) {
  if (cmd === 'node' && args[0] === '-e' && typeof args[1] === 'string') {
    const b64 = Buffer.from(args[1], 'utf8').toString('base64');
    return `node -e "eval(Buffer.from('${b64}','base64').toString('utf8'))"`;
  }
  if (cmd === 'python3' && args[0] === '-c' && typeof args[1] === 'string') {
    const b64 = Buffer.from(args[1], 'utf8').toString('base64');
    return `python3 -c "import base64;exec(base64.b64decode('${b64}').decode('utf-8'))"`;
  }
  const quote = (part) => `'${String(part).replace(/'/g, "'\\''")}'`;
  return [cmd, ...args].map(quote).join(' ');
}

function runProdCommand(
  cmd,
  args,
  stdinJson,
  { env = process.env, spawnFn = spawnSync, rawStdin, host = hostname() } = {},
) {
  const local = isProdLocalHost(env, host);
  const sshHost = env.AGENT_PASSAGE_SSH_HOST ?? DEFAULT_PROD_SSH_HOST;
  const input = rawStdin ?? (stdinJson === undefined ? undefined : JSON.stringify(stdinJson));
  const res = local
    ? spawnFn(cmd, args, { input, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 })
    : spawnFn(
        'ssh',
        [
          '-o',
          'BatchMode=yes',
          '-o',
          'ClearAllForwardings=yes',
          '-o',
          'ConnectTimeout=10',
          sshHost,
          formatRemoteSshCommand(cmd, args),
        ],
        {
          input,
          encoding: 'utf8',
          maxBuffer: 128 * 1024 * 1024,
        },
      );
  if (res.error) throw redactError(res.error);
  if (res.status !== 0) {
    throw new Error(
      `Remote command failed (${res.status}): ${redactSecrets((res.stderr || res.stdout || '').trim())}`,
    );
  }
  return res.stdout;
}

function parseRemoteJson(raw, label) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(
      `${label} returned non-JSON output: ${redactSecrets(String(raw).slice(0, 400))}`,
    );
  }
}

export function launchEnvForOptions(opts, env = process.env) {
  return {
    ...env,
    ...(opts?.realMacRunner ? { VERIFY_REAL_MAC_RUNNER: '1' } : {}),
  };
}

async function launchOwnLocalStack(repoRoot, runDir, env = process.env) {
  const portsFile = join(runDir, 'ports.json');
  if (existsSync(portsFile)) {
    throw new Error(`A stack already exists in ${runDir}; run vp.mjs cleanup first`);
  }
  const launchScript = join(repoRoot, '.claude', 'skills', 'verify-cairn', 'scripts', 'launch.mjs');
  const child = spawn(process.execPath, [launchScript], {
    cwd: repoRoot,
    env: { ...env, VERIFY_REPO_ROOT: repoRoot, VERIFY_RUN_DIR: runDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout?.on('data', (chunk) => {
    logs += chunk.toString();
  });
  child.stderr?.on('data', (chunk) => {
    logs += chunk.toString();
  });
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`launch.mjs exited early (${child.exitCode}): ${logs.slice(-2000)}`);
    }
    if (existsSync(portsFile)) {
      return { child, runDir };
    }
    await sleep(300);
  }
  child.kill('SIGTERM');
  throw new Error(`Timed out waiting for ${portsFile}: ${logs.slice(-2000)}`);
}

function queryLocalSqlite(dbPath, sql, params, repoRoot) {
  if (!existsSync(dbPath)) {
    return { ok: false, error: `Database missing at ${dbPath}`, rows: [] };
  }
  try {
    const requireServer = createRequire(join(repoRoot, 'apps', 'server', 'package.json'));
    const Database = requireServer('better-sqlite3');
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const rows = db.prepare(sql).all(...params);
      return { ok: true, rows };
    } finally {
      db.close();
    }
  } catch (err) {
    if (params.length === 0) {
      try {
        const out = execFileSync('sqlite3', ['-readonly', '-json', dbPath, sql], {
          encoding: 'utf8',
        });
        return { ok: true, rows: out.trim() ? JSON.parse(out) : [] };
      } catch {}
    }
    return { ok: false, error: String(err?.message ?? err), rows: [] };
  }
}

function tailLocalFile(filePath, lines) {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, 'utf8').trim();
    if (!raw) return '';
    return raw.split('\n').slice(-lines).join('\n');
  } catch {
    return null;
  }
}

async function readRunnerLatestManifest(env, fetchImpl) {
  const feedBase = (
    env.CAIRN_UPDATE_FEED_URL || 'https://github.com/xiechimon/cairn/releases'
  ).replace(/\/+$/, '');
  try {
    let res = await fetchImpl(`${feedBase}/download/runner-artifacts/runner-latest.json`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 404) {
      res = await fetchImpl(`${feedBase}/latest/download/runner-latest.json`, {
        signal: AbortSignal.timeout(10_000),
      });
    }
    if (!res.ok) return null;
    const data = await res.json();
    const version =
      typeof data?.version === 'string' && data.version.length > 0 ? data.version : null;
    if (!version) return null;
    const sha = typeof data?.sha === 'string' && data.sha.length > 0 ? data.sha : null;
    const publishedAt =
      typeof data?.publishedAt === 'string' && Number.isFinite(Date.parse(data.publishedAt))
        ? data.publishedAt
        : null;
    return { version, sha, publishedAt };
  } catch {
    return null;
  }
}

async function readRunnerLatestVersion(env, fetchImpl) {
  const manifest = await readRunnerLatestManifest(env, fetchImpl);
  return manifest?.version ?? null;
}

export function readRunnerProtocolFloor(
  repoRoot,
  { deployedSha = null, exec = execFileSync } = {},
) {
  const rels = [
    'packages/shared/src/records/runner-protocol.ts',
    'packages/shared/src/records/machine-capabilities.ts',
  ];
  const protocolOf = (source) =>
    /export\s+const\s+RUNNER_PROTOCOL_VERSION\s*=\s*(\d+)\s*;/.exec(source);
  if (deployedSha) {
    for (const rel of rels) {
      try {
        const match = protocolOf(
          exec('git', ['-C', repoRoot, 'show', `${deployedSha}:${rel}`], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          }),
        );
        if (match) return Number.parseInt(match[1], 10);
      } catch {}
    }
    return null;
  }
  for (const rel of rels) {
    try {
      const match = protocolOf(readFileSync(join(repoRoot, rel), 'utf8'));
      if (match) return Number.parseInt(match[1], 10);
    } catch {}
  }
  return 0;
}

async function readOptionalRunnerLatest(client) {
  try {
    if (typeof client.readRunnerLatestMeta === 'function') {
      const meta = await client.readRunnerLatestMeta();
      if (meta && typeof meta.version === 'string' && meta.version.length > 0) return meta;
    }
    const version = (await client.readRunnerLatest?.()) ?? null;
    return typeof version === 'string' && version.length > 0
      ? { version, sha: null, publishedAt: null }
      : null;
  } catch {
    return null;
  }
}

export async function createTargetClient(
  opts,
  {
    repoRoot = REPO_ROOT,
    env = process.env,
    fetchImpl = fetch,
    spawnFn = spawnSync,
    execFileSyncFn = execFileSync,
    host = hostname(),
  } = {},
) {
  if (opts.target === 'prod') {
    const port = Number(env.AGENT_PASSAGE_PROD_PORT ?? DEFAULT_PROD_PORT);
    return {
      target: 'prod',
      baseUrl: `http://127.0.0.1:${port}`,
      repoRoot,
      async requestJson(method, path, body) {
        const raw = runProdCommand(
          'python3',
          ['-c', buildRemoteHttpScript()],
          { method, path, body, port, timeoutMs: 15_000 },
          { env, spawnFn, host },
        );
        return parseRemoteJson(raw, 'remote request');
      },
      queryDb(sql, params = []) {
        const raw = runProdCommand(
          'python3',
          ['-c', buildRemoteDbScript()],
          { sql, params },
          { env, spawnFn, host },
        );
        return parseRemoteJson(raw, 'remote database query');
      },
      readDeployArtifacts() {
        const raw = runProdCommand('python3', ['-c', buildRemoteDeployScript()], undefined, {
          env,
          spawnFn,
          host,
        });
        return parseRemoteJson(raw, 'remote deploy probe');
      },
      async readRunnerLatest() {
        return readRunnerLatestVersion(env, fetchImpl);
      },
      async readRunnerLatestMeta() {
        return readRunnerLatestManifest(env, fetchImpl);
      },
      async readDesktopReleaseLag() {
        return probeDesktopReleaseLag({ repoRoot: REPO_ROOT, fetchImpl });
      },
      tailLogs(lines = 40) {
        const raw = runProdCommand('python3', ['-c', buildRemoteTailScript(lines)], undefined, {
          env,
          spawnFn,
          host,
        });
        return parseRemoteJson(raw, 'remote log tail');
      },
      isAncestor(ancestorSha, descendantSha) {
        if (!ancestorSha || !descendantSha) return false;
        if (descendantSha === ancestorSha || descendantSha.startsWith(ancestorSha)) return true;
        try {
          runProdCommand(
            'git',
            ['-C', 'cairn-runner', 'merge-base', '--is-ancestor', ancestorSha, descendantSha],
            undefined,
            { env, spawnFn, host },
          );
          return true;
        } catch {
          return isGitAncestor(ancestorSha, descendantSha, repoRoot, execFileSyncFn);
        }
      },
      changedPaths(from, to) {
        if (!from || !to) return null;
        try {
          const output = runProdCommand(
            'git',
            [
              '-C',
              'cairn-runner',
              'diff',
              '--no-renames',
              '--name-only',
              from,
              to,
              '--',
              ...RUNNER_PATHS,
            ],
            undefined,
            { env, spawnFn, host },
          );
          return output.split(/\r?\n/).filter((line) => line.length > 0);
        } catch {
          return gitChangedPaths(from, to, repoRoot, execFileSyncFn);
        }
      },
      async cleanup() {},
    };
  }

  let runDir = env.VERIFY_RUN_DIR ? resolve(env.VERIFY_RUN_DIR) : DEFAULT_LOCAL_RUN_DIR;
  let ownedStack = null;
  if (opts.ownStack || (opts.realMacRunner && !env.VERIFY_RUN_DIR)) {
    const ownedTempDir = !env.VERIFY_RUN_DIR;
    if (ownedTempDir) {
      runDir = join(tmpdir(), `cairn-passage-run-${randomUUID().slice(0, 8)}`);
    }
    try {
      ownedStack = await launchOwnLocalStack(repoRoot, runDir, launchEnvForOptions(opts, env));
    } catch (error) {
      if (ownedTempDir) {
        rmSync(runDir, { recursive: true, force: true });
      }
      throw error;
    }
  }

  const portsFile = join(runDir, 'ports.json');
  if (!existsSync(portsFile)) {
    throw new Error(
      `No local stack found (${portsFile} missing); run vp.mjs launch or pass --own-stack`,
    );
  }
  const stack = requireStack({
    scriptRoot: repoRoot,
    env: { ...env, VERIFY_RUN_DIR: runDir },
    live: false,
  });
  const baseUrl = stack.api;
  const dbPath = join(stack.homeDir, 'server', 'server.db');

  return {
    target: 'local',
    baseUrl,
    repoRoot,
    runDir,
    async requestJson(method, path, body) {
      const res = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      const text = await res.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {}
      return { status: res.status, data, text };
    },
    async openBrowserSession(config) {
      const appDir = join(repoRoot, 'apps', 'web');
      const script = buildBrowserSessionScript({
        origin: `http://127.0.0.1:${stack.webPort}`,
        pagePath: config.pagePath,
        viewport: config.viewport,
        timeoutMs: config.timeoutMs,
        scriptSource: config.scriptSource ?? null,
      });
      return parseBrowserSessionOutput(runLocalNodeScript(script, appDir, spawnFn));
    },
    async probeChat(config) {
      const appDir = join(repoRoot, 'apps', 'web');
      const script = buildChatLatencyScript({
        origin: `http://127.0.0.1:${stack.webPort}`,
        pagePath: config.pagePath,
        projectId: config.projectId,
        viewport: config.viewport,
        timeoutMs: config.timeoutMs,
        turns: config.turns,
        message: config.message,
      });
      return parseBrowserSessionOutput(runLocalNodeScript(script, appDir, spawnFn));
    },
    queryDb(sql, params = []) {
      return queryLocalSqlite(dbPath, sql, params, repoRoot);
    },
    readDeployArtifacts() {
      let localHeadSha = null;
      try {
        localHeadSha = execFileSyncFn('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], {
          encoding: 'utf8',
        }).trim();
      } catch {}
      return { deployedShaFile: null, deployJson: null, localHeadSha };
    },
    tailLogs(lines = 40) {
      return {
        serverErr: tailLocalFile(join(runDir, 'server.log'), lines),
        serverOut: tailLocalFile(join(runDir, 'web.log'), lines),
        daemonLog:
          tailLocalFile(
            join(stack.daemonHome ?? stack.homeDir ?? join(runDir, 'home'), 'daemon.log'),
            lines,
          ) ?? tailLocalFile(join(runDir, 'daemon.log'), lines),
      };
    },
    isAncestor(ancestorSha, descendantSha) {
      return isGitAncestor(ancestorSha, descendantSha, repoRoot, execFileSyncFn);
    },
    changedPaths(from, to) {
      return gitChangedPaths(from, to, repoRoot, execFileSyncFn);
    },
    async cleanup() {
      if (!ownedStack) return;
      const cleanupScript = join(
        repoRoot,
        '.claude',
        'skills',
        'verify-cairn',
        'scripts',
        'cleanup.mjs',
      );
      spawnFn(process.execPath, [cleanupScript], {
        cwd: repoRoot,
        env: { ...env, VERIFY_REPO_ROOT: repoRoot, VERIFY_RUN_DIR: ownedStack.runDir },
        encoding: 'utf8',
      });
      if (!env.VERIFY_RUN_DIR) {
        rmSync(ownedStack.runDir, { recursive: true, force: true });
      }
    },
  };
}

function resolveMachine(machines, selector) {
  if (!selector) {
    return (
      machines.find((m) => m.online === true && m.hubConnected === true) ?? machines[0] ?? null
    );
  }
  return machines.find((m) => m.id === selector || m.name === selector) ?? null;
}

function shortHostName(value) {
  return (
    String(value ?? '')
      .trim()
      .toLowerCase()
      .split('.')[0] ?? ''
  );
}

export async function runHealth(client, opts, { now = Date.now } = {}) {
  const [userMe, deployRes, versionRes, teamsRes, runnerLatestMeta] = await Promise.all([
    client.requestJson('GET', '/api/user/me'),
    client.requestJson('GET', '/api/server/deploy'),
    client.requestJson('GET', '/api/server/version'),
    client.requestJson('GET', '/api/teams'),
    client.target === 'prod' ? readOptionalRunnerLatest(client) : null,
  ]);
  const runnerLatestRelease = runnerLatestMeta?.version ?? null;
  const teamId = Array.isArray(teamsRes.data) ? teamsRes.data[0]?.id : null;
  const [machinesRes, diagRes, projectsRes] = teamId
    ? await Promise.all([
        client.requestJson('GET', `/api/teams/${teamId}/machines`),
        client.requestJson('GET', `/api/teams/${teamId}/chief/diagnostics`),
        client.requestJson('GET', `/api/teams/${teamId}/projects`),
      ])
    : [
        { status: 0, data: [] },
        { status: 0, data: null },
        { status: 0, data: [] },
      ];

  const machinesOk = teamId ? machinesRes.status === 200 && Array.isArray(machinesRes.data) : true;
  const machines = Array.isArray(machinesRes.data) ? machinesRes.data : [];
  const artifacts = client.readDeployArtifacts();
  const deployApiSha = deployRes.data?.deployed?.sha ?? null;
  const deployAlignment = evaluateDeployAlignment({
    target: client.target,
    expectSha: opts.expectSha ?? null,
    deploySha: artifacts.deployedShaFile ?? deployApiSha,
    deployRecordSha: artifacts.deployJson?.sha ?? deployApiSha,
    versionCommit: versionRes.data?.commit ?? null,
    machines,
    machinesStatus: machinesRes.status,
    machinesOk,
    localHeadSha: artifacts.localHeadSha ?? null,
    runnerLatest: runnerLatestMeta,
    now: now(),
    isAncestor: (anc, desc) => client.isAncestor(anc, desc),
    changedPaths: (from, to) =>
      client.changedPaths ? client.changedPaths(from, to) : gitChangedPaths(from, to),
  });

  const hostDisk = probeHostDiskFree(client.repoRoot ?? REPO_ROOT);
  const desktopLag = (await client.readDesktopReleaseLag?.()) ?? [];
  const health = evaluateHealth({
    target: client.target,
    userMe,
    teams: teamsRes,
    diagnostics: diagRes,
    machines,
    deployAlignment,
    realMacRunner: opts.realMacRunner === true,
    runnerFloor: {
      protocol:
        client.readDeployedProtocolFloor?.() ??
        readRunnerProtocolFloor(client.repoRoot ?? REPO_ROOT, {
          deployedSha: artifacts.deployedShaFile ?? deployApiSha ?? artifacts.localHeadSha ?? null,
        }),
      latestRelease: runnerLatestRelease,
      latestPublishedAt: runnerLatestMeta?.publishedAt ?? null,
    },
    hostDisk,
    desktopLag,
    now: now(),
  });

  if (
    client.target === 'prod' &&
    typeof client.readRunnerLatest === 'function' &&
    runnerLatestRelease === null
  ) {
    health.ok = false;
    health.checks.push({
      id: 'runner-latest-readable',
      ok: false,
      detail: 'published runner release could not be read',
    });
    health.errors.push(
      'published runner release could not be read; cannot verify enrolled runners are current',
    );
  }

  const projects = Array.isArray(projectsRes?.data) ? projectsRes.data : [];
  const currentHost = opts?.host ?? hostname();
  const currentShortHost = shortHostName(currentHost);
  const localProjectIssues = [];
  const skippedRemoteLocalProjects = [];
  for (const project of projects) {
    if (project?.archivedAt || project?.repoKind !== 'local' || !project?.localPath) continue;
    if (project.localMachineId && machines.length > 0) {
      const ownerMachine = machines.find((m) => m.id === project.localMachineId);
      if (!ownerMachine) {
        localProjectIssues.push(
          `${project.name ?? project.id}: unknown localMachineId ${project.localMachineId}`,
        );
        continue;
      }
      if (shortHostName(ownerMachine.name) !== currentShortHost) {
        skippedRemoteLocalProjects.push(`${project.name ?? project.id}@${ownerMachine.name}`);
        continue;
      }
    }
    if (!existsSync(project.localPath)) {
      localProjectIssues.push(
        `${project.name ?? project.id}: missing localPath ${project.localPath}`,
      );
      continue;
    }
    const baseBranch = project.baseBranch || 'main';
    if (baseBranch) {
      const originCheck = spawnSync(
        'git',
        ['-C', project.localPath, 'config', '--get', 'remote.origin.url'],
        { encoding: 'utf8', timeout: 5_000 },
      );
      if (originCheck.status === 0 && originCheck.stdout.trim().length > 0) {
        spawnSync('git', ['-C', project.localPath, 'fetch', '--quiet', 'origin'], {
          encoding: 'utf8',
          timeout: 10_000,
        });
      }
      const unpushed = spawnSync(
        'git',
        ['-C', project.localPath, 'rev-list', '--count', `origin/${baseBranch}..${baseBranch}`],
        { encoding: 'utf8', timeout: 5_000 },
      );
      if (unpushed.status === 0) {
        const count = Number.parseInt(unpushed.stdout.trim(), 10);
        if (Number.isFinite(count) && count > 0) {
          localProjectIssues.push(
            `${project.name ?? project.id}: ${baseBranch} has ${count} commit(s) not on origin/${baseBranch}; it cannot fast-forward`,
          );
        }
      }
    }
  }
  if (localProjectIssues.length > 0) {
    health.ok = false;
    health.checks.push({
      id: 'project-local-path',
      ok: false,
      detail: localProjectIssues.join('; '),
    });
    health.errors.push(`project localPath check failed: ${localProjectIssues.join('; ')}`);
  } else if (projects.some((p) => !p?.archivedAt && p?.repoKind === 'local' && p?.localPath)) {
    const detail =
      skippedRemoteLocalProjects.length > 0
        ? `all active local projects exist and base branches can fast-forward (remote skipped: ${skippedRemoteLocalProjects.join(', ')})`
        : 'all active local projects exist and base branches can fast-forward';
    health.checks.push({
      id: 'project-local-path',
      ok: true,
      detail,
    });
  }

  return {
    command: 'health',
    ...health,
    effectiveSha: deployAlignment.effectiveSha,
    deploy: deployRes.data?.deployed ?? artifacts.deployJson ?? null,
    serverVersion: versionRes.data ?? null,
    runnerLatestRelease,
    diagnostics: diagRes.data ?? null,
    machines,
    hostDisk,
  };
}

async function waitForDeploy(client, opts, deps = {}) {
  if (!opts.expectSha) throw new Error('--wait-deploy needs --expect-sha <sha>');
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  const deadline = now() + (opts.timeoutSet ? opts.timeoutMs : DEFAULT_DEPLOY_WAIT_MS);
  for (;;) {
    const report = await runHealth(client, opts, { now });
    const deployed = report.checks.some((c) => c.id === 'expect-sha-ancestor' && c.ok);
    const recording = report.checks.some((c) => c.id === 'deploy-record-match' && !c.ok);
    const runnersPending = report.pending === true;
    if ((deployed && !recording && !runnersPending) || now() >= deadline) return report;
    console.log(
      runnersPending && deployed && !recording
        ? 'waiting: runners are still self-updating to the latest release'
        : recording
          ? `waiting: prod switched to ${report.effectiveSha ?? 'unknown'} and has not recorded the deploy yet`
          : `waiting: ${opts.expectSha} is not deployed yet (prod at ${report.effectiveSha ?? 'unknown'})`,
    );
    await sleep(DEPLOY_POLL_MS);
  }
}

async function resolveProjectForProbe(client, teamId, opts, allowCreate) {
  if (opts.projectId) {
    return { projectId: opts.projectId, createdProjectId: null };
  }
  const projectsRes = await client.requestJson('GET', '/api/projects');
  if (projectsRes.status === 200 && Array.isArray(projectsRes.data)) {
    const active = projectsRes.data.find((p) => !p.archivedAt);
    if (active) return { projectId: active.id, createdProjectId: null };
  }
  if (!allowCreate) {
    throw new Error('No active project found; pass --project <id>');
  }
  const createRes = await client.requestJson('POST', '/api/projects', {
    name: `passage-probe-${Date.now() % 100_000}`,
    teamId,
  });
  if (createRes.status !== 201 || !createRes.data?.id) {
    throw new Error(`Failed to create probe project (${createRes.status}): ${createRes.text}`);
  }
  return { projectId: createRes.data.id, createdProjectId: createRes.data.id };
}

async function cleanupProbeArtifacts(client, { createdTodoId, createdProjectId, cleanup = true }) {
  if (!cleanup) return;
  if (createdTodoId) {
    await client.requestJson('DELETE', `/api/todos/${createdTodoId}`).catch(() => {});
  }
  if (createdProjectId) {
    await client.requestJson('DELETE', `/api/projects/${createdProjectId}`).catch(() => {});
  }
}

/** Worker session statuses after which the worker's turn is over. */
const WORKER_FINISHED = new Set(['completed', 'warm_idle', 'disposed', 'failed']);
const WORKER_SESSION_COLUMNS =
  'id, kind, status, machineId, runtime, createdAt, updatedAt, closedAt';
/** The probe only replies, so it needs a directory that exists on every macOS and Linux runner. */
const PROBE_CWD = '/tmp';

async function readWorkerSession(client, sessionId) {
  const res = await client.requestJson('GET', `/api/oar/sessions/${sessionId}`);
  if (res.status !== 200 || !res.data?.session) {
    throw new Error(`GET /api/oar/sessions/${sessionId} failed (${res.status})`);
  }
  return res.data.session;
}

export async function runCoordinatorTask(client, opts, { cleanup = true } = {}) {
  const teamsRes = await client.requestJson('GET', '/api/teams');
  const teamId = Array.isArray(teamsRes.data) ? teamsRes.data[0]?.id : null;
  if (!teamId) throw new Error('No team found via /api/teams');

  const [chiefRes, threadsRes, diagRes] = await Promise.all([
    client.requestJson('GET', `/api/teams/${teamId}/chief`),
    client.requestJson('GET', `/api/teams/${teamId}/chief/threads`),
    client.requestJson('GET', `/api/teams/${teamId}/chief/diagnostics`),
  ]);

  if (chiefRes.status !== 200) {
    throw new Error(`GET /api/teams/${teamId}/chief failed (${chiefRes.status})`);
  }
  if (threadsRes.status !== 200) {
    throw new Error(`GET /api/teams/${teamId}/chief/threads failed (${threadsRes.status})`);
  }

  let createdTodoId = null;
  let createdProjectId = null;
  let threadId = opts.threadId ?? diagRes.data?.threadId ?? threadsRes.data?.[0]?.id ?? null;
  let chiefMessageId = null;
  const marker = `passage-${Date.now() % 1_000_000}`;

  try {
    if (opts.live) {
      const projectInfo = await resolveProjectForProbe(client, teamId, opts, true);
      createdProjectId = projectInfo.createdProjectId;
      const clientMessageId = `${marker}-${randomUUID().slice(0, 8)}`;
      const machineHint = opts.machine ? ` Pin it to machine ${opts.machine}.` : '';
      const prompt = `[passage-probe] ${marker}: create one tiny read-only todo titled "[passage-probe] ${marker}" with spec "Read-only probe ${marker}; reply with PASSAGE_OK and do not edit any files.${machineHint}" and report back in this chat when done.`;
      const postRes = await client.requestJson('POST', `/api/teams/${teamId}/chief/threads`, {
        content: prompt,
        projectId: projectInfo.projectId,
        clientMessageId,
      });
      if (postRes.status !== 201 || !postRes.data?.thread?.id || !postRes.data?.message?.id) {
        throw new Error(
          `POST /api/teams/${teamId}/chief/threads failed (${postRes.status}): ${postRes.text}`,
        );
      }
      threadId = postRes.data.thread.id;
      chiefMessageId = postRes.data.message.id;

      const msgRow = client.queryDb(
        'SELECT id, threadId, role, createdAt FROM chief_message WHERE id = ?',
        [chiefMessageId],
      );
      if (!msgRow.ok || msgRow.rows.length === 0) {
        throw new Error(`SQLite chief_message missing row for ${chiefMessageId}`);
      }

      const deadline = Date.now() + opts.timeoutMs;
      let foundTodo = null;
      while (Date.now() < deadline) {
        const todosRes = await client.requestJson('GET', `/api/todos?teamId=${teamId}`);
        if (todosRes.status === 200 && Array.isArray(todosRes.data)) {
          foundTodo =
            todosRes.data.find(
              (t) =>
                (typeof t.title === 'string' && t.title.includes(marker)) ||
                (typeof t.spec === 'string' && t.spec.includes(marker)),
            ) ?? null;
          if (foundTodo?.oarSessionId) break;
        }
        await sleep(POLL_INTERVAL_MS);
      }
      if (!foundTodo) {
        throw new Error(`Timed out waiting for Coordinator to create probe todo ${marker}`);
      }
      createdTodoId = foundTodo.id;
      if (!foundTodo.oarSessionId) {
        throw new Error(
          `Coordinator created probe todo ${createdTodoId} but dispatched no worker session`,
        );
      }

      const todoDb = client.queryDb('SELECT id, title, phase, seqNum FROM todo WHERE id = ?', [
        createdTodoId,
      ]);
      if (!todoDb.ok || todoDb.rows.length === 0) {
        throw new Error(`SQLite todo row missing for ${createdTodoId}`);
      }
      const workerSession = await readWorkerSession(client, foundTodo.oarSessionId);

      return {
        command: 'coordinator-task',
        ok: true,
        mode: 'live',
        teamId,
        threadId,
        chiefMessageId,
        chiefMessageCreatedAt: postRes.data.message.createdAt ?? 0,
        todoId: createdTodoId,
        projectId: foundTodo.projectId ?? projectInfo.projectId,
        createdProjectId,
        sessionId: workerSession.id,
        workerSession: {
          id: workerSession.id,
          status: workerSession.status,
          machineId: workerSession.machineId,
        },
        todo: foundTodo,
        dbTodo: todoDb.rows[0],
        cleanedUp: cleanup,
      };
    }

    if (client.target === 'local') {
      const projectInfo = await resolveProjectForProbe(client, teamId, opts, true);
      createdProjectId = projectInfo.createdProjectId;
      const title = `[passage-probe] ${marker}`;
      const createRes = await client.requestJson(
        'POST',
        `/api/projects/${projectInfo.projectId}/todos`,
        {
          title,
          spec: `Deterministic probe ${marker}`,
          ...(opts.machine ? { machineId: opts.machine } : {}),
        },
      );
      if (createRes.status !== 201 || !createRes.data?.id) {
        throw new Error(
          `POST /api/projects/:id/todos failed (${createRes.status}): ${createRes.text}`,
        );
      }
      createdTodoId = createRes.data.id;
      const todosRes = await client.requestJson('GET', `/api/todos?teamId=${teamId}`);
      const listed = Array.isArray(todosRes.data)
        ? todosRes.data.find((t) => t.id === createdTodoId)
        : null;
      if (!listed)
        throw new Error(`Created probe todo ${createdTodoId} missing from GET /api/todos`);
      const todoDb = client.queryDb('SELECT id, title, phase, seqNum FROM todo WHERE id = ?', [
        createdTodoId,
      ]);
      if (!todoDb.ok || todoDb.rows.length === 0) {
        throw new Error(`SQLite todo row missing for ${createdTodoId}`);
      }
      return {
        command: 'coordinator-task',
        ok: true,
        mode: 'deterministic',
        teamId,
        threadId,
        todoId: createdTodoId,
        projectId: projectInfo.projectId,
        createdProjectId,
        sessionId: null,
        todo: listed,
        dbTodo: todoDb.rows[0],
        cleanedUp: cleanup,
      };
    }

    const todosRes = await client.requestJson('GET', `/api/todos?teamId=${teamId}`);
    const dbCheck = client.queryDb(
      'SELECT count(*) AS count FROM chief_thread WHERE teamId = ? AND archivedAt IS NULL',
      [teamId],
    );
    if (!dbCheck.ok) throw new Error(`SQLite read failed: ${dbCheck.error}`);
    return {
      command: 'coordinator-task',
      ok: true,
      mode: 'readonly',
      teamId,
      threadId,
      todoCount: Array.isArray(todosRes.data) ? todosRes.data.length : 0,
      chiefThreadCount: dbCheck.rows[0]?.count ?? 0,
      cleanedUp: true,
    };
  } finally {
    await cleanupProbeArtifacts(client, { createdTodoId, createdProjectId, cleanup });
  }
}

export async function runComputerRun(client, opts) {
  const teamsRes = await client.requestJson('GET', '/api/teams');
  const teamId = Array.isArray(teamsRes.data) ? teamsRes.data[0]?.id : null;
  if (!teamId) throw new Error('No team found via /api/teams');

  const [machinesRes, diagRes] = await Promise.all([
    client.requestJson('GET', `/api/teams/${teamId}/machines`),
    client.requestJson('GET', `/api/teams/${teamId}/chief/diagnostics`),
  ]);

  const apiMachines = Array.isArray(machinesRes.data) ? machinesRes.data : [];
  const diagMachines = Array.isArray(diagRes.data?.machines) ? diagRes.data.machines : [];
  const mergedMachines = apiMachines.map((m) => {
    const dm = diagMachines.find((d) => d.id === m.id);
    return { ...m, hubConnected: dm?.hubConnected ?? false };
  });

  const targetMachine = resolveMachine(mergedMachines, opts.machine);

  if (opts.live || opts.todoId || opts.sessionId || opts.machine) {
    if (!targetMachine) {
      throw new Error(
        opts.machine
          ? `Machine ${opts.machine} not found on team ${teamId}`
          : `No enrolled machine available on team ${teamId}`,
      );
    }
    if (!targetMachine.online || !targetMachine.hubConnected) {
      throw new Error(
        `Target machine ${targetMachine.name} (${targetMachine.id}) is not ready (online=${targetMachine.online}, hubConnected=${targetMachine.hubConnected})`,
      );
    }
  }

  if (!opts.live && !opts.todoId && !opts.sessionId) {
    const recentSessions = client.queryDb(
      `SELECT ${WORKER_SESSION_COLUMNS} FROM session
       WHERE kind = 'worker' AND machineId IS NOT NULL
       ORDER BY updatedAt DESC LIMIT 3`,
    );
    if (!recentSessions.ok) throw new Error(`SQLite session read failed: ${recentSessions.error}`);
    const latestSession = recentSessions.rows[0] ?? null;
    return {
      command: 'computer-run',
      ok: true,
      mode: 'readonly',
      teamId,
      machine: targetMachine
        ? {
            id: targetMachine.id,
            name: targetMachine.name,
            online: targetMachine.online,
            hubConnected: targetMachine.hubConnected,
          }
        : null,
      latestSession,
      traceId: latestSession ? otlpTraceIdOfBuild(latestSession.id) : null,
    };
  }

  const todoId = opts.todoId ?? null;
  let sessionId = opts.sessionId ?? null;
  if (!sessionId && todoId) {
    const todoRes = await client.requestJson('GET', `/api/todos/${todoId}`);
    if (todoRes.status !== 200 || !todoRes.data) {
      throw new Error(`GET /api/todos/${todoId} failed (${todoRes.status})`);
    }
    sessionId = todoRes.data.oarSessionId ?? null;
    if (!sessionId) {
      throw new Error(`Todo ${todoId} has no OAR worker session; dispatch it from the Coordinator`);
    }
  }
  if (!sessionId) {
    const marker = `passage-run-${Date.now() % 1_000_000}`;
    const dispatchRes = await client.requestJson('POST', '/api/oar/worker-sessions', {
      machineId: targetMachine.id,
      prompt: `Read-only computer-run probe ${marker}; reply with PASSAGE_RUN_OK and make no edits.`,
      cwd: PROBE_CWD,
      clientMessageId: marker,
    });
    if (dispatchRes.status !== 200 || !dispatchRes.data?.workerSessionId) {
      throw new Error(
        `POST /api/oar/worker-sessions failed (${dispatchRes.status}): ${dispatchRes.text}`,
      );
    }
    sessionId = dispatchRes.data.workerSessionId;
  }

  const deadline = Date.now() + opts.timeoutMs;
  let session = await readWorkerSession(client, sessionId);
  while (!WORKER_FINISHED.has(session.status) && Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
    session = await readWorkerSession(client, sessionId);
  }
  if (!WORKER_FINISHED.has(session.status)) {
    throw new Error(
      `Timed out waiting for worker session ${sessionId} to finish (status ${session.status})`,
    );
  }

  const traceId = otlpTraceIdOfBuild(sessionId);
  if (session.status === 'failed') {
    const runRes = await client.requestJson('GET', `/api/teams/${teamId}/runs/${sessionId}`);
    const reason = runRes.data?.failure?.text ?? 'no failure text';
    throw new Error(`Worker session ${sessionId} failed: ${reason} traceId=${traceId}`);
  }
  if (opts.machine && session.machineId !== targetMachine.id) {
    throw new Error(
      `Expected session.machineId=${targetMachine.id}, got ${session.machineId ?? 'null'}`,
    );
  }
  const sessionDb = client.queryDb(`SELECT ${WORKER_SESSION_COLUMNS} FROM session WHERE id = ?`, [
    sessionId,
  ]);
  if (!sessionDb.ok || sessionDb.rows.length === 0) {
    throw new Error(`SQLite session row missing for ${sessionId}`);
  }

  return {
    command: 'computer-run',
    ok: true,
    mode: 'live',
    teamId,
    todoId,
    sessionId,
    sessionStatus: session.status,
    machineId: session.machineId,
    workerFinishedAt: session.closedAt ?? session.updatedAt,
    traceId,
    langfusePath: langfuseObservationsPath(traceId),
    dbSession: sessionDb.rows[0],
  };
}

export async function runChatResult(client, opts) {
  const teamsRes = await client.requestJson('GET', '/api/teams');
  const teamId = Array.isArray(teamsRes.data) ? teamsRes.data[0]?.id : null;
  if (!teamId) throw new Error('No team found via /api/teams');

  const [chiefRes, threadsRes, diagRes] = await Promise.all([
    client.requestJson(
      'GET',
      `/api/teams/${teamId}/chief${opts.threadId ? `?threadId=${encodeURIComponent(opts.threadId)}` : ''}`,
    ),
    client.requestJson('GET', `/api/teams/${teamId}/chief/threads`),
    client.requestJson('GET', `/api/teams/${teamId}/chief/diagnostics`),
  ]);

  if (chiefRes.status !== 200) {
    throw new Error(`GET /api/teams/${teamId}/chief failed (${chiefRes.status})`);
  }

  const threadId = opts.threadId ?? diagRes.data?.threadId ?? threadsRes.data?.[0]?.id ?? null;
  if (!threadId) {
    return {
      command: 'chat-result',
      ok: true,
      mode: 'empty',
      teamId,
      threadId: null,
      messageCount: 0,
    };
  }

  if (opts.live && (opts.todoId || opts.sessionId || opts.chiefMessageId)) {
    const deadline = Date.now() + opts.timeoutMs;
    let matchedMessage = null;
    while (Date.now() < deadline) {
      const msgRes = await client.requestJson('GET', `/api/conversations/${threadId}/messages`);
      if (msgRes.status === 200 && Array.isArray(msgRes.data?.messages)) {
        const candidates = msgRes.data.messages.filter((m) => m.role === 'assistant');
        matchedMessage =
          candidates.find((m) => {
            const raw = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
            return (
              (opts.todoId && raw.includes(opts.todoId)) ||
              (opts.sessionId && raw.includes(opts.sessionId)) ||
              (opts.workerFinishedAt && m.createdAt >= opts.workerFinishedAt) ||
              (!opts.todoId &&
                !opts.sessionId &&
                opts.chiefMessageId &&
                m.createdAt >= (opts.sinceCreatedAt ?? 0))
            );
          }) ?? null;
        if (matchedMessage) break;
      }
      await sleep(POLL_INTERVAL_MS);
    }
    if (!matchedMessage) {
      throw new Error(`Timed out waiting for Coordinator reply in thread ${threadId}`);
    }
  }

  const transcriptRes = await client.requestJson('GET', `/api/conversations/${threadId}/messages`);
  if (transcriptRes.status !== 200) {
    throw new Error(`GET /api/conversations/${threadId}/messages failed (${transcriptRes.status})`);
  }

  const dbMessages = client.queryDb(
    'SELECT id, threadId, role, createdAt FROM chief_message WHERE threadId = ? ORDER BY createdAt DESC LIMIT 5',
    [threadId],
  );

  return {
    command: 'chat-result',
    ok: true,
    mode: opts.live ? 'live' : 'readonly',
    teamId,
    threadId,
    messageCount: Array.isArray(transcriptRes.data?.messages)
      ? transcriptRes.data.messages.length
      : 0,
    dbRecentMessages: dbMessages.rows ?? [],
  };
}

export async function runDiagnose(client, opts) {
  const teamsRes = await client
    .requestJson('GET', '/api/teams')
    .catch(() => ({ status: 0, data: [] }));
  const teamId = Array.isArray(teamsRes.data) ? teamsRes.data[0]?.id : null;
  const diagRes = teamId
    ? await client
        .requestJson('GET', `/api/teams/${teamId}/chief/diagnostics`)
        .catch(() => ({ status: 0, data: null }))
    : { status: 0, data: null };

  let todoRow = null;
  let sessionId = opts.sessionId ?? null;
  if (!sessionId && opts.todoId) {
    todoRow =
      client.queryDb('SELECT id, title, phase, latestBuildId FROM todo WHERE id = ?', [opts.todoId])
        .rows?.[0] ?? null;
    sessionId = todoRow?.latestBuildId ?? null;
  }
  const workerSessions = () => {
    if (sessionId !== null) {
      return client.queryDb(`SELECT ${WORKER_SESSION_COLUMNS} FROM session WHERE id = ?`, [
        sessionId,
      ]).rows;
    }
    if (opts.todoId) return [];
    return client.queryDb(
      `SELECT ${WORKER_SESSION_COLUMNS} FROM session
       WHERE kind = 'worker' AND status = 'failed'
       ORDER BY updatedAt DESC LIMIT 5`,
    ).rows;
  };
  const annotatedSessions = (workerSessions() ?? []).map((row) => {
    const traceId = otlpTraceIdOfBuild(row.id);
    return { ...row, traceId, langfusePath: langfuseObservationsPath(traceId) };
  });

  const primaryTraceId =
    annotatedSessions[0]?.traceId ?? diagRes.data?.recentFailures?.[0]?.traceId ?? null;

  const logs = client.tailLogs(40);

  return {
    command: 'diagnose',
    ok: true,
    teamId,
    coreToolsPresent: diagRes.data?.coordinator?.coreToolsPresent ?? null,
    missingCoreTools: diagRes.data?.coordinator?.missingCoreTools ?? [],
    recentFailures: diagRes.data?.recentFailures ?? [],
    todo: todoRow,
    workerSessions: annotatedSessions,
    traceId: primaryTraceId,
    langfusePath: primaryTraceId ? langfuseObservationsPath(primaryTraceId) : null,
    logs,
  };
}

export async function runApi(client, opts) {
  const res = await client.requestJson(opts.method, opts.requestPath, opts.body);
  const status = Number(res.status ?? 0);
  return {
    command: 'api',
    ok: status > 0 && status < 400,
    target: client.target,
    method: opts.method,
    path: opts.requestPath,
    status,
    data: res.data ?? null,
    ...(res.data === null && res.text ? { text: res.text } : {}),
  };
}

export async function runBrowserSession(client, opts) {
  const scriptSource =
    opts.script === undefined ? null : readFileSync(resolve(opts.script), 'utf8');
  const result = await client.openBrowserSession({
    pagePath: opts.pagePath,
    viewport: { width: 1440, height: 732 },
    timeoutMs: opts.timeoutMs,
    scriptSource,
  });
  const image = Buffer.from(result.screenshotBase64 ?? '', 'base64');
  if (image.length === 0) throw new Error('browser session produced no screenshot');
  const checks = [];
  const pageStatus = Number(result.pageStatus ?? 0);
  if (opts.script === undefined) {
    checks.push({
      id: 'page-load',
      ok: pageStatus > 0 && pageStatus < 400,
      detail: `status=${pageStatus > 0 ? pageStatus : 'none'}`,
    });
  }
  checks.push({
    id: 'no-auth-gate',
    ok: result.gateVisible !== true,
    detail: result.gateVisible === true ? 'token gate visible' : 'authenticated page content',
  });
  return {
    command: 'browser-session',
    ok: checks.every((check) => check.ok),
    target: client.target,
    url: result.url ?? null,
    title: result.title ?? null,
    pageStatus,
    checks,
    logs: Array.isArray(result.logs) ? result.logs : [],
    screenshotsBase64: result.shots ?? {},
    screenshotBase64: image.toString('base64'),
  };
}

function median(values) {
  const numbers = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (numbers.length === 0) return null;
  const middle = Math.floor(numbers.length / 2);
  return numbers.length % 2 === 0
    ? Math.round((numbers[middle - 1] + numbers[middle]) / 2)
    : numbers[middle];
}

export async function runChatLatency(client, opts) {
  const result = await client.probeChat({
    pagePath: opts.pagePath,
    projectId: opts.projectId,
    viewport: { width: 1440, height: 732 },
    timeoutMs: opts.timeoutMs,
    turns: opts.turns,
    message: opts.message,
  });
  const checks = [];
  const pageStatus = Number(result.pageStatus ?? 0);
  checks.push({
    id: 'page-load',
    ok: pageStatus > 0 && pageStatus < 400,
    detail: `status=${pageStatus > 0 ? pageStatus : 'none'}`,
  });
  checks.push({
    id: 'no-auth-gate',
    ok: result.gateVisible !== true,
    detail: result.gateVisible === true ? 'token gate visible' : 'authenticated page content',
  });
  const turns = (result.turns ?? []).map((turn) => {
    const { screenshotBase64, ...rest } = turn;
    return { ...rest, screenshotBase64 };
  });
  const measured = turns.filter((turn) => Number.isFinite(turn.firstModelTextMs));
  checks.push({
    id: 'model-text-observed',
    ok: measured.length === turns.length && turns.length > 0,
    detail: `${measured.length}/${turns.length} turns showed model text`,
  });
  return {
    command: 'chat-latency',
    ok: checks.every((check) => check.ok),
    target: client.target,
    url: result.url ?? null,
    title: result.title ?? null,
    pageStatus,
    message: opts.message,
    checks,
    p50: {
      userRowMs: median(turns.map((turn) => turn.userRowMs)),
      firstReplyMs: median(turns.map((turn) => turn.firstReplyMs)),
      ackMs: median(turns.map((turn) => turn.ackMs)),
      firstModelTextMs: median(turns.map((turn) => turn.firstModelTextMs)),
    },
    turns,
    requests: result.requests ?? [],
  };
}

export async function runTopJourneys(client, opts) {
  const stages = [];
  const context = {
    todoId: opts.todoId ?? null,
    projectId: opts.projectId ?? null,
    createdProjectId: null,
    sessionId: opts.sessionId ?? null,
    threadId: opts.threadId ?? null,
    chiefMessageId: null,
    sinceCreatedAt: 0,
  };

  let overallOk = true;
  let failureError = null;
  let diagnosis = null;

  try {
    const health = await runHealth(client, opts);
    stages.push({ stage: 'health', ok: health.ok, result: health });
    if (!health.ok) {
      throw new Error(health.errors.join('; '));
    }

    const coord = await runCoordinatorTask(client, { ...opts, ...context }, { cleanup: false });
    stages.push({ stage: 'coordinator-task', ok: coord.ok, result: coord });
    context.todoId = coord.todoId ?? context.todoId;
    context.projectId = coord.projectId ?? context.projectId;
    context.createdProjectId = coord.createdProjectId ?? context.createdProjectId;
    context.sessionId = coord.sessionId ?? context.sessionId;
    context.threadId = coord.threadId ?? context.threadId;
    context.chiefMessageId = coord.chiefMessageId ?? context.chiefMessageId;
    context.sinceCreatedAt = coord.chiefMessageCreatedAt ?? context.sinceCreatedAt;

    const comp = await runComputerRun(client, {
      ...opts,
      todoId: opts.live ? context.todoId : null,
      sessionId: opts.live ? context.sessionId : null,
    });
    stages.push({ stage: 'computer-run', ok: comp.ok, result: comp });
    context.sessionId = comp.sessionId ?? context.sessionId;
    context.workerFinishedAt = comp.workerFinishedAt ?? null;

    const chat = await runChatResult(client, {
      ...opts,
      todoId: context.todoId,
      sessionId: context.sessionId,
      threadId: context.threadId,
      chiefMessageId: context.chiefMessageId,
      sinceCreatedAt: context.sinceCreatedAt,
      workerFinishedAt: context.workerFinishedAt,
    });
    stages.push({ stage: 'chat-result', ok: chat.ok, result: chat });
  } catch (err) {
    overallOk = false;
    failureError = String(err?.message ?? err);
    diagnosis = await runDiagnose(client, {
      ...opts,
      todoId: context.todoId,
      sessionId: context.sessionId,
    }).catch((diagErr) => ({ error: String(diagErr?.message ?? diagErr) }));
  } finally {
    await cleanupProbeArtifacts(client, {
      createdTodoId: opts.todoId ? null : context.todoId,
      createdProjectId: context.createdProjectId,
      cleanup: true,
    });
  }

  return {
    command: 'top-journeys',
    ok: overallOk,
    target: client.target,
    error: failureError,
    stages,
    diagnosis,
  };
}

function printHumanSummary(report) {
  if (report.command === 'health') {
    for (const c of report.checks ?? []) {
      console.log(`${c.pending ? 'PENDING' : c.ok ? 'PASS' : 'FAIL'}  ${c.id}  ${c.detail}`);
    }
    for (const err of report.errors ?? []) console.log(`ERROR ${err}`);
    console.log(
      report.ok
        ? report.pending
          ? 'RESULT PENDING (runners are still self-updating; re-run or pass --wait-deploy)'
          : 'RESULT PASS'
        : `RESULT FAIL (${(report.errors ?? []).length} error(s))`,
    );
    return;
  }
  if (report.command === 'top-journeys') {
    for (const s of report.stages ?? []) {
      console.log(`${s.ok ? 'PASS' : 'FAIL'}  stage:${s.stage}`);
    }
    if (!report.ok) {
      console.error(`FAIL  top-journeys: ${report.error}`);
      if (report.diagnosis) {
        console.error(JSON.stringify(report.diagnosis, null, 2));
      }
    }
    return;
  }
  if (report.command === 'chat-latency') {
    for (const c of report.checks ?? []) {
      console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.id}  ${c.detail}`);
    }
    console.log(
      `p50  user-row ${report.p50?.userRowMs ?? '-'} ms  first-reply ${report.p50?.firstReplyMs ?? '-'} ms  ack ${report.p50?.ackMs ?? '-'} ms  model-text ${report.p50?.firstModelTextMs ?? '-'} ms`,
    );
    for (const turn of report.turns ?? []) {
      console.log(
        `turn ${turn.turn}  first-reply ${turn.firstReplyMs ?? '-'} ms  model-text ${turn.firstModelTextMs ?? '-'} ms  ${String(
          turn.firstModelText ?? '',
        )
          .replace(/\s+/g, ' ')
          .slice(0, 60)}`,
      );
    }
    return;
  }
  if (report.command === 'browser-session') {
    for (const c of report.checks ?? []) {
      console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.id}  ${c.detail}`);
    }
    console.log(`page  ${report.url ?? 'unknown'}  ${report.title ?? ''}`.trim());
    console.log(`shot  ${report.screenshot ?? 'not written'}`);
    for (const shot of report.screenshots ?? []) console.log(`shot  ${shot}`);
    for (const line of report.logs ?? []) console.log(`log   ${line}`);
    return;
  }
  console.log(JSON.stringify(report, null, 2));
}

function prodReadOnly(opts) {
  return opts.command === 'health' || (opts.command === 'api' && opts.method === 'GET');
}

export async function runCli(argv, deps = {}) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(USAGE);
    return { exitCode: 0, report: null };
  }

  const repoRoot = deps.repoRoot ?? REPO_ROOT;
  const env = deps.env ?? process.env;
  const outDirRaw =
    opts.outDir ??
    env.VERIFY_EVIDENCE_DIR ??
    (opts.command === 'browser-session' || opts.command === 'chat-latency'
      ? join(
          repoRoot,
          '.claude',
          'verify-evidence',
          `${new Date().toISOString().replace(/[:.]/g, '-')}-${opts.command}`,
        )
      : null);
  const outDir = assertSafeOutDir(outDirRaw, repoRoot);

  const clientFactory = deps.createClient ?? createTargetClient;
  const client = await clientFactory(opts, { repoRoot, env });

  let rawReport;
  try {
    switch (opts.command) {
      case 'health':
        rawReport = opts.waitDeploy
          ? await waitForDeploy(client, opts, deps)
          : await runHealth(client, opts);
        break;
      case 'coordinator-task':
        rawReport = await runCoordinatorTask(client, opts);
        break;
      case 'computer-run':
        rawReport = await runComputerRun(client, opts);
        break;
      case 'chat-result':
        rawReport = await runChatResult(client, opts);
        break;
      case 'top-journeys':
        rawReport = await runTopJourneys(client, opts);
        break;
      case 'diagnose':
        rawReport = await runDiagnose(client, opts);
        break;
      case 'api':
        rawReport = await runApi(client, opts);
        break;
      case 'browser-session':
        rawReport = await runBrowserSession(client, opts);
        break;
      case 'chat-latency':
        rawReport = await runChatLatency(client, opts);
        break;
      default:
        throw new Error(`Unsupported command: ${opts.command}`);
    }
  } finally {
    await client.cleanup();
  }

  if (rawReport.screenshotBase64 !== undefined) {
    if (!outDir) throw new Error('browser-session needs an output directory');
    mkdirSync(outDir, { recursive: true });
    const screenshot = join(outDir, 'browser-session.png');
    writeFileSync(screenshot, Buffer.from(rawReport.screenshotBase64, 'base64'));
    const shots = rawReport.screenshotsBase64 ?? {};
    const written = Object.entries(shots).map(([name, base64]) => {
      const path = join(outDir, `${name}.png`);
      writeFileSync(path, Buffer.from(String(base64), 'base64'));
      return path;
    });
    rawReport = { ...rawReport, screenshot, screenshots: written };
    delete rawReport.screenshotBase64;
    delete rawReport.screenshotsBase64;
  }

  if (Array.isArray(rawReport.turns)) {
    if (!outDir) throw new Error('chat-latency needs an output directory');
    mkdirSync(outDir, { recursive: true });
    rawReport = {
      ...rawReport,
      turns: rawReport.turns.map((turn) => {
        if (typeof turn.screenshotBase64 !== 'string') return turn;
        const { screenshotBase64, ...rest } = turn;
        const screenshot = join(outDir, `turn-${turn.turn}.png`);
        writeFileSync(screenshot, Buffer.from(screenshotBase64, 'base64'));
        return { ...rest, screenshot };
      }),
    };
  }

  const report = redactReport(rawReport);

  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'result.json'), `${JSON.stringify(report, null, 2)}\n`);
  }

  if (opts.json || opts.command === 'api') {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHumanSummary(report);
  }

  return { exitCode: report.ok === false ? 1 : 0, report };
}

const isEntrypoint =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  if (!process.argv.slice(2).some((a) => a === '--help' || a === '-h')) {
    refuseIfOpsScriptsStale('agent-passage');
  }
  runCli(process.argv.slice(2))
    .then(({ exitCode }) => {
      process.exitCode = exitCode;
    })
    .catch((err) => {
      console.error(redactString(err?.message ?? err));
      process.exitCode = 1;
    });
}
