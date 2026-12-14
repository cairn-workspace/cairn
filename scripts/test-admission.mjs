import { acquireSlot, leaseEnv, slotResources, slotWorkerBudget } from './heavy-slots.mjs';

const admission = Symbol.for('cairn.testAdmission');
const LIGHT_TEST_FILE_LIMIT = 4;
const TEST_FILE_ARG = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const VITEST_BIN = /(?:^|\/)vitest(?:\/|\.mjs$)|node_modules\/vitest/;
const PLAYWRIGHT_BIN = /(?:^|\/)(?:@playwright\/test|playwright)\/cli\.js$|(?:^|\/)playwright\.js$/;

export function isVitestRunner(argv = process.argv) {
  return typeof argv[1] === 'string' && VITEST_BIN.test(argv[1]);
}

export function isPlaywrightRunner(argv = process.argv) {
  return typeof argv[1] === 'string' && PLAYWRIGHT_BIN.test(argv[1]);
}

function enabled(value) {
  return value !== undefined && value !== '' && value !== '0' && value !== 'false';
}

export function selectedTestFiles(argv = process.argv) {
  return argv.slice(2).filter((token) => !token.startsWith('-') && TEST_FILE_ARG.test(token));
}

export function heavyRunAuthorized(env = process.env) {
  return enabled(env.CI) || enabled(env.CAIRN_MINI_TEST) || enabled(env.CAIRN_LOCAL_HEAVY);
}

export function assertLocalTestRunAllowed(tool, argv = process.argv, env = process.env) {
  const runner = tool === 'vitest' ? isVitestRunner(argv) : isPlaywrightRunner(argv);
  if (!runner) return;
  if (tool === 'playwright') {
    if (enabled(env.CI) || argv.includes('--list')) return;
    const files = selectedTestFiles(argv);
    if (files.length === 1) return;
    throw new Error(
      'Playwright refuses a full or multi-file local E2E run on non-CI hosts (even with CAIRN_LOCAL_HEAVY=1). Run one explicit spec file locally, or let CI Linux run the full suite.',
    );
  }
  if (heavyRunAuthorized(env)) return;
  const files = selectedTestFiles(argv);
  if (files.length === 1) return;
  throw new Error(
    'vitest refuses a multi-file local run on this machine. Run one explicit test file here, or use ~/.agents/mini-test/mini-test <worktree> -- <cmd>; CAIRN_LOCAL_HEAVY=1 is the explicit escape hatch.',
  );
}

export function lightTestRun(argv = process.argv) {
  if (!isVitestRunner(argv)) return null;
  const files = selectedTestFiles(argv);
  if (files.length === 0 || files.length > LIGHT_TEST_FILE_LIMIT) return null;
  return `${files.length} test file${files.length === 1 ? '' : 's'}`;
}

export function admitTestRun({ light = null } = {}) {
  const label = isPlaywrightRunner() ? 'playwright' : 'vitest';
  process[admission] ??= acquireSlot({ light, label }).then((lease) => {
    Object.assign(process.env, leaseEnv(lease));
    return lease;
  });
  return process[admission];
}

export async function testRunPort(base) {
  const lease = await admitTestRun();
  return lease === null ? Number(base) : slotResources(lease.slot, { E2E_PORT: String(base) }).port;
}

export async function testRunWorkers() {
  const lease = await admitTestRun({ light: lightTestRun() });
  return slotWorkerBudget(lease) ?? undefined;
}
