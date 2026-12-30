import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { evaluateSingleMachineMatrix } from '../ops/verify/single-machine-e2e-matrix.mjs';

export const BETA_GOLDEN_JOURNEYS = [
  {
    id: 'cold-launch-safe-auto-update',
    number: 1,
    title: 'Cold launch & safe auto-update (Windows NTFS + macOS Dock inode preserved)',
    zeroMocks: true,
    platforms: ['windows-ntfs', 'macos-dock'],
    preconditions: [
      'Clean app data directory with no prior running Cairn daemon or server',
      'Signed release archive hosted on update mirror for both macOS and Windows',
    ],
    steps: [
      'Cold launch Cairn native client on macOS (pinned in Dock) and Windows (NTFS install path)',
      'Record macOS .app bundle inode and Windows executable version prior to update',
      'Trigger auto-update check, download, verify archive signature, and apply in-place update',
      'Relaunch updated client and confirm healthy connection without re-pairing',
    ],
    assertions: [
      'Cold launch reaches interactive shell with zero crash or orphan daemon',
      'macOS Dock inode preserved across in-place update without broken Dock icon',
      'Windows NTFS atomic replace succeeds without file-lock failure or leftover temp binary',
    ],
    commands: [
      'node --test scripts/testing/nsh-update-mirror.test.mjs',
      'node --test scripts/testing/install-sh.test.mjs scripts/testing/install-ps1.test.mjs',
      'node scripts/testing/verify-cairn/scripts/drive-nsh-first-run.mjs',
    ],
    referencedScripts: [
      'scripts/testing/nsh-update-mirror.test.mjs',
      'scripts/testing/install-sh.test.mjs',
      'scripts/testing/install-ps1.test.mjs',
      'scripts/testing/verify-cairn/scripts/drive-nsh-first-run.mjs',
    ],
  },
  {
    id: 'provider-add-test-real-chat',
    number: 2,
    title: 'Account / API-key provider add + test + real chat turn',
    zeroMocks: true,
    platforms: ['macos', 'linux', 'windows'],
    preconditions: [
      'Isolated real-stack server and runner launched with --real-agent (zero stub LLM)',
      'Valid real account login or API-key provider credential available',
    ],
    steps: [
      'Open Settings > Accounts & Providers in native apps/nsh connected to real server',
      'Add an Account or API-key provider and click Test Connection',
      'Return to Coordinator and send a real chat prompt',
      'Await full real model streaming response and verify persistence after reload',
    ],
    assertions: [
      'Provider connection test succeeds against live upstream endpoint without mock headers',
      'Real chat turn streams tokens cleanly and persists in SQLite via real server and runner',
      'Zero console errors, dual error banners, or stuck spinners',
    ],
    commands: [
      'node scripts/testing/verify-cairn/scripts/launch.mjs --real-agent',
      'node scripts/testing/verify-cairn/scripts/doctor.mjs',
      'node scripts/testing/verify-cairn/scripts/vp.mjs drive nsh-native agent-walk --force -- --send="Reply with BETA-OK"',
    ],
    referencedScripts: [
      'scripts/testing/verify-cairn/scripts/launch.mjs',
      'scripts/testing/verify-cairn/scripts/doctor.mjs',
      'scripts/testing/verify-cairn/scripts/vp.mjs',
    ],
  },
  {
    id: 'task-dispatch-steer-archive-restore',
    number: 3,
    title: 'Task dispatch -> mid-run steer -> completion -> archive / read-only restore',
    zeroMocks: true,
    platforms: ['macos', 'linux'],
    preconditions: ['Real Cairn server, runner, and CLI connected to a real workspace repository'],
    steps: [
      'Dispatch a multi-step task from Coordinator to a live runner',
      'Send a mid-run steer instruction while the runner is actively executing',
      'Wait for task completion and verify steered output is reflected in final artifact',
      'Archive the completed task, then open it in read-only archive mode and restore it',
    ],
    assertions: [
      'Mid-run steer is delivered to the active runner without dropping or duplicating turns',
      'Archived task opens strictly read-only with complete transcript and work trace',
      'Restored task returns to active workspace state with intact history',
    ],
    commands: [
      'node scripts/testing/verify-cairn/scripts/vp.mjs drive agent-passages',
      'node scripts/testing/verify-cairn/scripts/vp.mjs drive nsh-native live',
    ],
    referencedScripts: [
      'scripts/testing/verify-cairn/scripts/vp.mjs',
      'scripts/testing/verify-cairn/scripts/drive-agent-passages.mjs',
      'scripts/testing/verify-cairn/scripts/drive-nsh-live.mjs',
    ],
  },
  {
    id: 'live-screen-ws-streaming',
    number: 4,
    title: 'Browser / desktop live screen real WebSocket streaming',
    zeroMocks: true,
    platforms: ['macos', 'linux'],
    preconditions: [
      'Real server and desktop/browser live screen capture daemon running on target host',
    ],
    steps: [
      'Open Live Screen panel in native apps/nsh against the real server WebSocket endpoint',
      'Observe continuous live frames from browser and desktop capture over real WebSocket',
      'Trigger pointer/keyboard interaction and reconnect after brief stream interruption',
    ],
    assertions: [
      'Real WebSocket stream delivers live frames without WKWebView disconnect loops',
      'Interactive controls reach the target surface and stream recovers cleanly after reconnect',
    ],
    commands: [
      'node --test scripts/testing/nsh-desktop-screen.test.mjs',
      'node scripts/testing/verify-cairn/scripts/vp.mjs drive nsh-native live',
    ],
    referencedScripts: [
      'scripts/testing/nsh-desktop-screen.test.mjs',
      'scripts/testing/verify-cairn/scripts/vp.mjs',
    ],
  },
  {
    id: 'three-machine-tailscale-remote-dispatch',
    number: 5,
    title:
      '3-machine isolated Tailscale enrollment (MacBook / Mac mini / Linux) & remote task dispatch',
    zeroMocks: true,
    platforms: ['macbook', 'mac-mini', 'linux'],
    preconditions: [
      'Three isolated machines (MacBook, Mac mini, Linux) connected on Tailscale tailnet',
      'Real Cairn server and runner binaries installed on each machine',
    ],
    steps: [
      'Enroll MacBook, Mac mini, and Linux runners into the isolated Cairn server over Tailscale',
      'Confirm all three machines show online with accurate platform capabilities in Machines UI',
      'Dispatch a remote task targeting a peer machine and observe live progress and completion',
    ],
    assertions: [
      'All 3 machines (MacBook, Mac mini, Linux) enroll and heartbeat cleanly over Tailscale',
      'Remote task dispatch executes on the selected peer machine and streams results back',
      'Disconnecting one peer degrades gracefully without breaking the other two machines',
    ],
    commands: [
      'node scripts/testing/verify-cairn/scripts/enroll-machine.mjs',
      'node scripts/testing/verify-cairn/scripts/doctor.mjs',
    ],
    referencedScripts: [
      'scripts/testing/verify-cairn/scripts/enroll-machine.mjs',
      'scripts/testing/verify-cairn/scripts/doctor.mjs',
    ],
  },
];

export function validateJourneyCatalog(journeys = BETA_GOLDEN_JOURNEYS, repoRoot = '') {
  const errors = [];
  if (!Array.isArray(journeys) || journeys.length !== 5) {
    errors.push(
      `Expected exactly 5 journeys, got ${Array.isArray(journeys) ? journeys.length : 0}`,
    );
  }
  const seenIds = new Set();
  for (const journey of journeys ?? []) {
    if (!journey.id || seenIds.has(journey.id)) {
      errors.push(`Duplicate or missing journey id: ${journey.id}`);
    }
    seenIds.add(journey.id);
    if (journey.zeroMocks !== true) {
      errors.push(`Journey ${journey.id} must enforce zeroMocks: true`);
    }
    if (!Array.isArray(journey.steps) || journey.steps.length === 0) {
      errors.push(`Journey ${journey.id} must define non-empty steps`);
    }
    if (!Array.isArray(journey.assertions) || journey.assertions.length === 0) {
      errors.push(`Journey ${journey.id} must define non-empty assertions`);
    }
    if (!Array.isArray(journey.commands) || journey.commands.length === 0) {
      errors.push(`Journey ${journey.id} must define runnable commands`);
    }
    if (repoRoot && Array.isArray(journey.referencedScripts)) {
      for (const rel of journey.referencedScripts) {
        if (!existsSync(join(repoRoot, rel))) {
          errors.push(`Journey ${journey.id} references missing script: ${rel}`);
        }
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

export function evaluateBetaGate(
  evidenceByJourneyId = {},
  journeys = BETA_GOLDEN_JOURNEYS,
  options = {},
) {
  const blockers = [];
  const evaluated = [];
  let passedCount = 0;

  for (const journey of journeys) {
    const rec = evidenceByJourneyId[journey.id];
    if (!rec) {
      blockers.push(`${journey.id}: missing real-stack execution evidence`);
      evaluated.push({
        id: journey.id,
        title: journey.title,
        status: 'missing',
        mocked: null,
        reason: 'missing evidence',
      });
      continue;
    }
    if (rec.mocked !== false) {
      blockers.push(
        `${journey.id}: mocked run is disallowed for Beta Golden Journeys (mocked must be false)`,
      );
      evaluated.push({
        id: journey.id,
        title: journey.title,
        status: 'fail',
        mocked: rec.mocked,
        reason: 'mocked run disallowed',
      });
      continue;
    }
    if (rec.status !== 'pass') {
      blockers.push(`${journey.id}: status is ${String(rec.status ?? 'unknown')} (expected pass)`);
      evaluated.push({
        id: journey.id,
        title: journey.title,
        status: String(rec.status ?? 'fail'),
        mocked: false,
        reason: rec.notes ?? 'journey failed',
      });
      continue;
    }
    if (!Array.isArray(rec.evidence) || rec.evidence.length === 0) {
      blockers.push(`${journey.id}: missing evidence artifact references`);
      evaluated.push({
        id: journey.id,
        title: journey.title,
        status: 'fail',
        mocked: false,
        reason: 'missing evidence artifacts',
      });
      continue;
    }
    passedCount += 1;
    evaluated.push({
      id: journey.id,
      title: journey.title,
      status: 'pass',
      mocked: false,
      durationMs: typeof rec.durationMs === 'number' ? rec.durationMs : 0,
      evidence: rec.evidence,
      reason: '',
    });
  }

  let singleMachineMatrix = null;
  if (options.singleMachineMatrix !== undefined || options.requireSingleMachine === true) {
    singleMachineMatrix = evaluateSingleMachineMatrix(options.singleMachineMatrix ?? {});
    for (const r of singleMachineMatrix.results) {
      if (!r.ok) blockers.push(`single-machine:${r.id}: ${r.failures.join('; ')}`);
    }
  }
  return {
    decision: blockers.length === 0 && passedCount === journeys.length ? 'GO' : 'NO_GO',
    passedCount,
    totalCount: journeys.length,
    blockers,
    journeys: evaluated,
    ...(singleMachineMatrix ? { singleMachineMatrix } : {}),
  };
}

export function formatBetaGateMarkdown(report) {
  const lines = [
    `# Beta Go/No-Go Golden Journeys Verdict: ${report.decision}`,
    '',
    `- Passed: ${report.passedCount}/${report.totalCount} (zero-mock real-stack required)`,
    '',
    '| Journey ID | Status | Mocked | Detail |',
    '| --- | --- | --- | --- |',
    ...report.journeys.map(
      (j) =>
        `| ${j.id} | ${j.status.toUpperCase()} | ${j.mocked === false ? 'no' : String(j.mocked)} | ${j.reason} |`,
    ),
  ];
  if (report.singleMachineMatrix) {
    lines.push(
      '',
      '## Single-Machine 4-Matrix Gate',
      '',
      '| Matrix ID | Status | Detail |',
      '| --- | --- | --- |',
      ...report.singleMachineMatrix.results.map(
        (r) => `| ${r.id} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.ok ? '' : r.failures.join('; ')} |`,
      ),
    );
  }
  if (report.blockers.length > 0) {
    lines.push('', '## Blockers', ...report.blockers.map((b) => `- ${b}`));
  }
  return lines.join('\n');
}

function buildTemplate() {
  return {
    schemaVersion: 1,
    releaseCandidate: '',
    recordedAt: new Date().toISOString(),
    journeys: Object.fromEntries(
      BETA_GOLDEN_JOURNEYS.map((j) => [
        j.id,
        { status: 'pending', mocked: false, durationMs: 0, evidence: [] },
      ]),
    ),
  };
}

function main(argv) {
  const [command, ...args] = argv;
  if (command === 'list') {
    if (args.includes('--json')) {
      process.stdout.write(`${JSON.stringify(BETA_GOLDEN_JOURNEYS, null, 2)}\n`);
    } else {
      for (const j of BETA_GOLDEN_JOURNEYS) {
        process.stdout.write(`${j.number}. ${j.id} — ${j.title}\n`);
      }
    }
    return 0;
  }
  if (command === 'init-template') {
    const outAt = args.indexOf('--out');
    const outPath = outAt >= 0 && args[outAt + 1] ? resolve(args[outAt + 1]) : null;
    const payload = JSON.stringify(buildTemplate(), null, 2);
    if (outPath) {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${payload}\n`);
    } else {
      process.stdout.write(`${payload}\n`);
    }
    return 0;
  }
  if (command === 'verify') {
    const inAt = args.indexOf('--input');
    const inPath = inAt >= 0 && args[inAt + 1] ? resolve(args[inAt + 1]) : null;
    if (!inPath || !existsSync(inPath)) {
      process.stderr.write(
        'Usage: node scripts/testing/beta-golden-journeys.mjs verify --input <results.json> [--out <report.json>]\n',
      );
      return 2;
    }
    const parsed = JSON.parse(readFileSync(inPath, 'utf8'));
    const evidenceMap = parsed?.journeys ?? parsed ?? {};
    const report = evaluateBetaGate(evidenceMap, BETA_GOLDEN_JOURNEYS, {
      singleMachineMatrix: parsed?.singleMachineMatrix,
      requireSingleMachine: args.includes('--require-single-machine'),
    });
    const outAt = args.indexOf('--out');
    if (outAt >= 0 && args[outAt + 1]) {
      const outPath = resolve(args[outAt + 1]);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
    }
    process.stdout.write(`${formatBetaGateMarkdown(report)}\n`);
    return report.decision === 'GO' ? 0 : 1;
  }
  process.stderr.write(
    'Usage: node scripts/testing/beta-golden-journeys.mjs <list [--json] | init-template [--out <path>] | verify --input <path> [--out <path>]>\n',
  );
  return 2;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2));
}
