import { homedir } from 'node:os';
import { join } from 'node:path';

const DROPPED_ENV_KEYS = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
];

export function parseLaunchOptions(argv = [], env = {}) {
  let realAgent = env.VERIFY_REAL_AGENT === '1';
  let withRunner =
    realAgent || env.VERIFY_REAL_MAC_RUNNER === '1' || env.VERIFY_WITH_RUNNER === '1';
  let hostLogin = realAgent || env.VERIFY_HOST_LOGIN === '1';

  for (const arg of argv) {
    if (arg === '--real-agent') {
      realAgent = true;
      withRunner = true;
      hostLogin = true;
      continue;
    }
    if (arg === '--with-runner' || arg === '--real-mac-runner') {
      withRunner = true;
      continue;
    }
    if (arg === '--host-login') {
      hostLogin = true;
      continue;
    }
    throw new Error(`unknown launch option "${arg}"`);
  }

  return { realAgent, withRunner, hostLogin };
}

export function buildDaemonEnv(
  baseEnv,
  {
    daemonHome,
    homeDir,
    stackId,
    hostLogin = false,
    hostHome = homedir(),
    stackIdEnv = 'CAIRN_VERIFY_STACK_ID',
  },
) {
  const daemonEnv = {
    ...baseEnv,
    CAIRN_HOME: daemonHome,
    CAIRN_AGENT_IMPORT_HOME: hostLogin ? hostHome : homeDir,
    PI_CODING_AGENT_DIR: join(daemonHome, 'homes', 'pi'),
    NO_PROXY: '*',
    [stackIdEnv]: stackId,
  };
  for (const key of DROPPED_ENV_KEYS) {
    delete daemonEnv[key];
  }
  return daemonEnv;
}

export function hasReadyHostLogin(snapshot) {
  const accounts = snapshot?.accounts;
  if (!accounts || typeof accounts !== 'object') return false;
  for (const entries of Object.values(accounts)) {
    if (!Array.isArray(entries)) continue;
    if (entries.some((entry) => entry?.hostLogin === true && entry?.status === 'ready')) {
      return true;
    }
  }
  return false;
}
