import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { ensureStandardCliPathsInEnv } from '@cairn/oar-runtime';
import { BRAND, ENV_VARS, PROVIDER_COMMAND_NOTICE, sleep } from '@cairn/shared';
import { runLocalApiCommand } from '@cairn/shared/local-api-command';
import { runPasswordCommand } from '@cairn/shared/owner-password';
import { parentPidFromEnv, watchParentProcess } from '@cairn/shared/parent-watch';
import {
  acquireRunnerLockWaiting,
  releaseRunnerLock,
  runnerAlreadyServingMessage,
} from '@cairn/shared/runner-lock';
import { runTokenCommand } from '@cairn/shared/token-command';
import { Command, InvalidArgumentError } from 'commander';
import {
  buildOarWorkerRuntime,
  createOarHostTools,
  HostToolRejectedError,
  type OarWorkerRuntimeOptions,
  type OarWorkerRuntimeWiring,
  type WorkerConnectorToolDescriptor,
} from './engine/cli-worker-tools.js';
import {
  connectOarMachineRunner,
  type OarMachineRunnerOptions,
} from './engine/machine-oar-runner.js';
import { runStdioMcpBridge } from './engine/oar/mcp-bridge.js';
import { realDoctorEnv, runDoctorCommand } from './inventory/doctor.js';
import { browseLanCairnHosts } from './inventory/mdns-discovery.js';
import { registerSessionSearchCommand } from './inventory/sessions/cli-command.js';
import { registerOutsideUsageCommand } from './inventory/usage/outside-usage-process.js';
import {
  type ForegroundRunnerOptionsInput,
  foregroundRunnerOptions,
} from './machine/cli-foreground-options.js';
import {
  type DaemonConfig,
  type DaemonConfigInput,
  loadDaemonConfig,
  WorkspacesDirError,
} from './machine/config.js';
import {
  clearLocalVncPassword,
  clearMacUnlockCredentials,
  getMacUnlockStatus,
  hasLocalVncPassword,
  saveLocalVncPassword,
  saveMacUnlockCredentials,
} from './machine/desktop/mac-vnc-credentials.js';
import { startDesktopHostServer } from './machine/desktop-host/service.js';
import { machineNameSuffix, pendingEnrollment, readPendingApproval } from './machine/enroll.js';
import { migrateLegacyRunnerWrapper } from './machine/legacy-wrapper.js';
import { createDaemonLogger } from './machine/log.js';
import { yieldToServer } from './machine/priority.js';
import { ensurePrivateDir } from './machine/private-fs.js';
import { followTerminalProxy } from './machine/proxy.js';
import { applyServiceEnv, realServiceHost } from './machine/runner-service.js';
import { ensureDaemonShellEnv } from './machine/shell-env.js';
import {
  forgetMachine,
  loadDaemonJson,
  loadMachineJson,
  type StatePaths,
  statePaths,
} from './machine/state.js';
import {
  assertNoTokenInArgv,
  DAEMON_LOG_REDIRECTED_ENV,
  isAlive,
  type RunnerStart,
  runSupervisor,
  serviceManagerFor,
  startRunner,
  stopRunner,
} from './machine/supervisor.js';
import { runSpeechWorker, SPEECH_WORKER_COMMAND } from './machine/transcribe/speech-worker.js';
import { DAEMON_VERSION } from './machine/version.js';
import {
  activateWebTools,
  agentReachEnabled,
  ensureWebTools,
  readScrapling,
  runAgentReach,
  setAgentReachEnabled,
} from './machine/web-tools.js';
import { runStdioMcpProxyCli } from './sync/mcp-proxy-cli.js';
import { runSelfUpdateBootstrap } from './updater/bootstrap.js';
import {
  classifyRunnerInstall,
  readRunnerReleaseVersion,
  readSelfUpdateState,
} from './updater/index.js';
import {
  BOOTSTRAP_ENV,
  BOOTSTRAP_INTERNAL_ERROR_EXIT_CODE,
  BOOTSTRAP_PROTOCOL,
  BOOTSTRAP_SUPERVISOR_ROLE,
  runBootstrapShim,
  writeBootstrapConfirmation,
} from './updater/shim.js';

interface StartOptions {
  foreground?: boolean;
  team?: string;
  name?: string;
  server?: string;
  workspacesDir?: string;
  keepAwakeFile?: string;
  managedByDesktop?: boolean;
}

function configInput(opts: StartOptions): DaemonConfigInput {
  return {
    ...(opts.foreground !== undefined ? { foreground: opts.foreground } : {}),
    ...(opts.team !== undefined ? { teamId: opts.team } : {}),
    ...(opts.name !== undefined ? { name: opts.name } : {}),
    ...(opts.server !== undefined ? { serverUrl: opts.server } : {}),
    ...(opts.workspacesDir !== undefined ? { workspacesDir: opts.workspacesDir } : {}),
  };
}

function passthroughArgv(opts: StartOptions): string[] {
  const argv = ['start', '--foreground'];
  if (opts.team) argv.push('--team', opts.team);
  if (opts.name) argv.push('--name', opts.name);
  if (opts.server) argv.push('--server', opts.server);
  if (opts.workspacesDir) argv.push('--workspaces-dir', opts.workspacesDir);
  if (opts.keepAwakeFile) argv.push('--keep-awake-file', opts.keepAwakeFile);
  if (opts.managedByDesktop) argv.push('--managed-by-desktop');
  return argv;
}

export {
  buildOarWorkerRuntime,
  createOarHostTools,
  type ForegroundRunnerOptionsInput,
  foregroundRunnerOptions,
  HostToolRejectedError,
  type OarWorkerRuntimeOptions,
  type OarWorkerRuntimeWiring,
  type WorkerConnectorToolDescriptor,
};

function reportStarted(started: RunnerStart): void {
  const cli = BRAND.runnerCommandName;
  if (started.kind === 'failed') {
    process.stderr.write(
      `Could not start ${started.noun} ${started.unit}: ${started.detail}\nSee ${started.logsHint}.\n`,
    );
    process.exitCode = 1;
    return;
  }
  if (started.kind === 'deferred-swap') return void process.stdout.write(`${started.message}\n`);
  if (started.kind === 'detached') {
    process.stdout.write(`Started in background (pid ${started.pid})\n`);
    if (started.serviceFailure !== null) {
      process.stderr.write(
        `warning: it is not a service, so it will not come back after a reboot or logout (service manager unavailable: ${started.serviceFailure}).\n` +
          `To keep it running, run \`${cli} start --foreground\` under your own process manager (pm2, a container restart policy).\n`,
      );
    }
    return;
  }
  const { noun } = started;
  const { unit, pid, own, state, linger } = started.service;
  const lines = {
    started: own
      ? `Started as ${noun} ${unit} (pid ${pid}); it comes back by itself after a reboot, logout or crash.`
      : `Started your own ${noun} ${unit} (pid ${pid}); ${cli} left its file unchanged.`,
    'already-running': `Already running as ${noun} ${unit} (pid ${pid}).`,
    'options-changed': `Already running as ${noun} ${unit} (pid ${pid}). Run \`${cli} restart\` to apply the new options.`,
    'next-boot': `Already running (pid ${started.legacyPid}) from an older \`${cli} start\`. It now also ${started.returns}; run \`${cli} restart\` to move it under ${noun} ${unit} now.`,
  };
  process.stdout.write(`${lines[state]}\n`);
  if (linger === 'enabled') {
    process.stdout.write(
      `Enabled lingering for ${started.user} so it also starts at boot before you log in.\n`,
    );
  } else if (linger === 'refused') {
    process.stderr.write(
      `It starts when you log in. To start it at boot before anyone logs in, run: sudo loginctl enable-linger ${started.user}\n`,
    );
  } else if (linger === 'login' && state === 'started') {
    process.stdout.write(
      'After a restart it starts when you log in; turn on automatic login if this Mac must come back unattended.\n',
    );
  }
}

function reportStopped(result: Awaited<ReturnType<typeof stopRunner>>): void {
  if (result.deferred && result.message) return void process.stdout.write(`${result.message}\n`);
  const { service, noun } = result;
  if (service?.kind === 'removed' && !service.own)
    return void process.stdout.write(
      `Stopped and disabled your ${noun} ${service.unit}; ${BRAND.runnerCommandName} left its file in place.\n`,
    );
  if (service?.kind === 'removed')
    return void process.stdout.write(
      `Stopped. It stays off, also after a reboot, until you run \`${BRAND.runnerCommandName} start\`.\n`,
    );
  if (service?.kind === 'unavailable') {
    process.stderr.write(
      service.removedFile
        ? `warning: the service manager was unreachable, so a Runner it already runs keeps running until the next reboot; ${service.unit} is removed and will not start again.\n`
        : `warning: the service manager was unreachable, so your ${service.unit} stays enabled and may start again after a reboot.\n`,
    );
  }
  process.stdout.write(result.stopped ? 'Stopped\n' : 'Daemon was not running\n');
}

function serviceStatusLine(home: string): string | null {
  const host = realServiceHost();
  const manager = serviceManagerFor(host.platform);
  if (manager === null) return null;
  const status = manager.status(host, home);
  if (status.kind === 'none') {
    return `Service: none; this Runner does not come back after a reboot until you run \`${BRAND.runnerCommandName} start\``;
  }
  if (status.kind === 'unavailable') return `Service: ${status.unit} (service manager unreachable)`;
  if (status.active === 'failed') {
    return `Service: ${status.unit} failed; see ${manager.logsHint(status.unit)}`;
  }
  if (status.enabled === 'enabled')
    return `Service: ${status.unit} (${status.active}, ${manager.returns})`;
  return `Service: ${status.unit} (${status.active}, ${status.enabled})`;
}

export { ensureDaemonShellEnv } from './machine/shell-env.js';

export interface ForegroundRunDeps {
  readonly connectRunner?: typeof connectOarMachineRunner;
  readonly exitProcess?: (code: number) => void;
  readonly lockWaitMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly watchParent?: typeof watchParentProcess;
  readonly getPpid?: () => number;
}

export async function runForeground(opts: StartOptions, deps?: ForegroundRunDeps): Promise<void> {
  yieldToServer();
  await ensureDaemonShellEnv();
  ensureStandardCliPathsInEnv();
  let config: DaemonConfig;
  try {
    config = loadDaemonConfig(configInput(opts));
  } catch (err) {
    if (err instanceof WorkspacesDirError) {
      process.stderr.write(`${err.message}\n`);
      process.exitCode = 1;
      return;
    }
    throw err;
  }
  const paths = statePaths(config.home, config.workspacesDir);
  const logger = createDaemonLogger({
    logFile: paths.daemonLog,
    stdout: process.env[DAEMON_LOG_REDIRECTED_ENV] !== '1',
  });
  const proxyLine = followTerminalProxy(config.serverUrl);
  if (proxyLine !== null) logger.raw(proxyLine);
  ensurePrivateDir(paths.home);
  const lock = await acquireRunnerLockWaiting(config.home, {
    timeoutMs: deps?.lockWaitMs ?? RUNNER_LOCK_WAIT_MS,
  });
  if (!lock.acquired) {
    const message = runnerAlreadyServingMessage(lock.pid);
    process.stderr.write(`${message}\n`);
    logger.raw(message);
    process.exitCode = 1;
    return;
  }
  try {
    process.env[ENV_VARS.home] = config.home;
    activateWebTools(config.home);
    const stopController = new AbortController();
    let stopSignal = () => stopController.abort();
    const done = new Promise<void>((resolve) => {
      stopSignal = () => {
        stopController.abort();
        resolve();
      };
    });
    const onTerm = () => stopSignal();
    const onInt = () => stopSignal();
    process.on('SIGTERM', onTerm);
    process.on('SIGINT', onInt);
    const readPpid = deps?.getPpid ?? (() => process.ppid);
    const initialPpid = readPpid();
    const envParentPid = parentPidFromEnv(process.env);
    const parentPid =
      envParentPid ?? (opts.managedByDesktop && initialPpid > 1 ? initialPpid : null);
    let parentDead = false;
    const watchParent = deps?.watchParent ?? watchParentProcess;
    const stopParentWatch =
      parentPid === null
        ? () => {}
        : watchParent({
            pid: parentPid,
            getPpid: readPpid,
            onDead: () => {
              parentDead = true;
              stopSignal();
            },
          });
    const keepalive = setInterval(() => {}, 60_000);
    keepalive.unref?.();
    let runner: Awaited<ReturnType<typeof connectOarMachineRunner>> | undefined;
    let runnerOptions: OarMachineRunnerOptions | undefined;
    let swapExitCode: number | null = null;
    let shutdownTimedOut = false;
    try {
      logger.machine(`connecting runner to ${config.serverUrl}`);
      try {
        if (deps?.connectRunner !== undefined) {
          runner = await deps.connectRunner({} as OarMachineRunnerOptions);
        } else {
          runnerOptions = foregroundRunnerOptions({
            config,
            paths,
            logger,
            signal: stopController.signal,
            ...(opts.managedByDesktop ? { managedByDesktop: true } : {}),
          });
          runner = await connectOarMachineRunner(runnerOptions);
        }
      } catch (error) {
        if (!stopController.signal.aborted) throw error;
      }
      if (runner !== undefined) {
        logger.machine(
          `runner online (machineId=${runner.machineId}); streaming ${config.serverUrl}`,
        );
        await Promise.race([done, runner.done]);
        if (runner.selfUpdateExitCode !== null) {
          swapExitCode = runner.selfUpdateExitCode;
          process.exitCode = swapExitCode;
        }
      } else {
        await done;
      }
    } finally {
      stopController.abort();
      const shutdownTimeoutMs = deps?.shutdownTimeoutMs ?? SHUTDOWN_FORCE_EXIT_MS;
      const runCleanup = async () => {
        if (runner !== undefined) {
          await runner.dispose('closed', parentDead ? { force: true } : undefined);
        } else if (runnerOptions !== undefined) {
          await runnerOptions.desktop?.close().catch(() => {});
          await runnerOptions.machineTools.close?.().catch(() => {});
        }
      };
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          runCleanup(),
          new Promise<void>((resolve) => {
            timeoutHandle = setTimeout(() => {
              shutdownTimedOut = true;
              resolve();
            }, shutdownTimeoutMs);
            timeoutHandle.unref?.();
          }),
        ]);
      } finally {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      }
      clearInterval(keepalive);
      process.off('SIGTERM', onTerm);
      process.off('SIGINT', onInt);
      stopParentWatch();
    }
    if (shutdownTimedOut) {
      releaseRunnerLock(config.home);
      (deps?.exitProcess ?? process.exit)(1);
      return;
    }
    if (swapExitCode !== null) {
      releaseRunnerLock(config.home);
      (deps?.exitProcess ?? process.exit)(swapExitCode);
      return;
    }
  } finally {
    releaseRunnerLock(config.home);
  }
}

const RUNNER_LOCK_WAIT_MS = 45_000;
const SHUTDOWN_FORCE_EXIT_MS = 10_000;
const DESKTOP_HOST_SHUTDOWN_FORCE_EXIT_MS = 10_000;

export function desktopHostRuntimeVersion(
  baseVersion: string,
  entryPath: string,
  serverEntryPath?: string,
): string {
  const trimmedEntry = entryPath.trim();
  if (trimmedEntry === '') return baseVersion;
  let runnerBytes: Buffer;
  try {
    runnerBytes = readFileSync(trimmedEntry);
  } catch {
    return baseVersion;
  }
  const hash = createHash('sha256');
  hash.update('runner\0');
  hash.update(runnerBytes);
  const trimmedServer = serverEntryPath?.trim() ?? '';
  if (trimmedServer !== '') {
    try {
      const serverBytes = readFileSync(trimmedServer);
      hash.update('\0server\0');
      hash.update(serverBytes);
    } catch {
      // Optional server entry may not exist in runner-only invocations.
    }
  }
  return `${baseVersion}+${hash.digest('hex').slice(0, 16)}`;
}

export function createDesktopHostShutdown(options: {
  readonly close: () => Promise<void> | undefined;
  readonly shutdownTimeoutMs?: number;
  readonly exitProcess?: (code: number) => void;
}): () => Promise<void> {
  const timeoutMs = Math.max(
    1,
    Math.floor(options.shutdownTimeoutMs ?? DESKTOP_HOST_SHUTDOWN_FORCE_EXIT_MS),
  );
  const exitProcess = options.exitProcess ?? process.exit;
  let shutdownPromise: Promise<void> | null = null;
  return (): Promise<void> => {
    if (shutdownPromise !== null) return shutdownPromise;
    shutdownPromise = (async () => {
      let timedOut = false;
      let failed = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve()
            .then(() => options.close())
            .catch(() => {
              failed = true;
            }),
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              timedOut = true;
              resolve();
            }, timeoutMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      exitProcess(timedOut || failed ? 1 : 0);
    })();
    return shutdownPromise;
  };
}

export function buildProgram(): Command {
  const program = new Command().enablePositionalOptions();
  program
    .name(BRAND.runnerCommandName)
    .description(`${BRAND.runnerCommandName} executor daemon (02 §5.1 command face)`)
    .version(DAEMON_VERSION, '-v, --version');

  program
    .command('start')
    .description(
      'Start the daemon as a service that comes back after a reboot (systemd user unit on Linux, launchd agent on macOS)',
    )
    .option('-f, --foreground', 'run attached (for pm2/systemd/containers)')
    .option('--team <id>', 'team id for non-interactive enroll')
    .option('--name <name>', 'machine name (default hostname)')
    .option('--server <url>', 'server URL')
    .option('--workspaces-dir <dir>', 'persistent workspaces root (parent must exist)')
    .option('--keep-awake-file <path>', 'desktop keep-awake mode file')
    .option(
      '--managed-by-desktop',
      'the desktop app owns this runner binary; never update it in place',
    )
    .action(async (opts: StartOptions) => {
      if (opts.foreground) {
        await runForeground(opts);
        return;
      }
      await ensureDaemonShellEnv();
      let config: DaemonConfig;
      try {
        config = loadDaemonConfig(configInput(opts));
      } catch (err) {
        if (err instanceof WorkspacesDirError) {
          process.stderr.write(`${err.message}\n`);
          process.exitCode = 1;
          return;
        }
        throw err;
      }
      followTerminalProxy(config.serverUrl);
      const paths = statePaths(config.home, config.workspacesDir);
      const skipEnrollWait = config.apiKey !== undefined || loadMachineJson(paths) !== null;
      const started = await startRunner({
        home: config.home,
        runnerArgv: passthroughArgv(opts),
        restart: false,
        rewrite: passthroughArgv(opts).length > 2,
        ...(config.apiKey !== undefined ? { apiKey: config.apiKey } : {}),
      });
      reportStarted(started);
      if (started.kind !== 'failed' && !skipEnrollWait) {
        await printEnrollmentUrl(paths, config.serverUrl, config.name);
      }
    });

  program
    .command('supervise', { hidden: true })
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .helpOption(false)
    .action(async () => {
      const { home } = loadDaemonConfig({});
      applyServiceEnv(home, process.env);
      await ensureDaemonShellEnv();
      const argv = process.argv.slice(2);
      const idx = argv.indexOf('supervise');
      const runnerArgv = idx >= 0 ? argv.slice(idx + 1) : argv;
      assertNoTokenInArgv(runnerArgv);
      await runSupervisor({ home, runnerArgv });
    });

  program
    .command('mcp-bridge', { hidden: true })
    .description(
      'Run the credential-free stdio MCP bridge the runtime spawns for a host-tools socket',
    )
    .requiredOption('--socket <path>', 'runner host-tools Unix socket path')
    .action(async (opts: { socket: string }) => {
      await runStdioMcpBridge({ socketPath: opts.socket });
    });

  program
    .command(SPEECH_WORKER_COMMAND, { hidden: true })
    .argument('<engine>')
    .argument('<model>')
    .action((engine: string, model: string) => runSpeechWorker(engine, model));

  registerOutsideUsageCommand(program);
  registerSessionSearchCommand(program);

  program
    .command('mcp-proxy', { hidden: true })
    .description('Proxy stdio MCP JSON-RPC requests to a Cairn-managed remote MCP connector')
    .argument('<slug>', 'MCP connector slug')
    .action(async (slug: string) => {
      await runStdioMcpProxyCli({ slug });
    });

  program
    .command('stop')
    .description('Stop the daemon and keep it off, also after a reboot, until the next start')
    .action(async () => {
      const config = loadDaemonConfig({});
      reportStopped(await stopRunner(config.home));
    });

  program
    .command('restart')
    .description(
      'Restart the daemon; with options, replace the ones it was started with (none keeps them)',
    )
    .option('--server <url>', 'server URL (default: the one this machine enrolled with)')
    .option('--name <name>', 'machine name (default hostname)')
    .option('--team <id>', 'team id for non-interactive enroll')
    .option('--workspaces-dir <dir>', 'persistent workspaces root (parent must exist)')
    .action(async (_opts: StartOptions, cmd: Command) => {
      await ensureDaemonShellEnv();
      const config = loadDaemonConfig(configInput(cmd.opts<StartOptions>()));
      const startOpts = cmd.opts<StartOptions>();
      followTerminalProxy(config.serverUrl);
      const paths = statePaths(config.home, config.workspacesDir);
      const skipEnrollWait = config.apiKey !== undefined || loadMachineJson(paths) !== null;
      const started = await startRunner({
        home: config.home,
        runnerArgv: passthroughArgv(startOpts),
        restart: true,
        rewrite: passthroughArgv(startOpts).length > 2,
      });
      reportStarted(started);
      if (started.kind !== 'failed' && !skipEnrollWait) {
        await printEnrollmentUrl(paths, config.serverUrl, config.name);
      }
    });

  program
    .command('logs')
    .description('Print daemon.log (tail); -f follows')
    .option('-f, --follow', 'follow new lines')
    .action(async (opts: { follow?: boolean }) => {
      const config = loadDaemonConfig({});
      const logPath = statePaths(config.home).daemonLog;
      if (!existsSync(logPath)) {
        process.stdout.write('(no daemon.log yet)\n');
        return;
      }
      process.stdout.write(readFileSync(logPath, 'utf8'));
      if (!opts.follow) return;
      let offset = statSync(logPath).size;
      for (;;) {
        await sleep(500);
        if (!existsSync(logPath)) continue;
        const size = statSync(logPath).size;
        if (size > offset) {
          const buf = Buffer.alloc(size - offset);
          const fd = openSync(logPath, 'r');
          readSync(fd, buf, 0, buf.length, offset);
          closeSync(fd);
          process.stdout.write(buf.toString('utf8'));
          offset = size;
        }
      }
    });

  program
    .command('logout')
    .description('Forget this machine locally (server record is kept)')
    .action(async () => {
      const config = loadDaemonConfig({});
      await stopRunner(config.home);
      const forgot = forgetMachine(statePaths(config.home, config.workspacesDir));
      process.stdout.write(
        forgot
          ? 'Forgot this machine (server-side record kept; re-enroll reuses the same machineId)\n'
          : 'Not enrolled\n',
      );
    });

  program
    .command('status')
    .description('Show local machine/daemon state')
    .action(() => {
      const config = loadDaemonConfig({});
      const paths = statePaths(config.home, config.workspacesDir);
      const machine = loadMachineJson(paths);
      const daemon = loadDaemonJson(paths);
      process.stdout.write(
        machine
          ? `Enrolled: machine ${machine.machineId} (team ${machine.teamId}, server ${machine.serverUrl})\n`
          : 'Not enrolled\n',
      );
      if (machine === null) {
        const pending = readPendingApproval(paths);
        if (pending !== null) {
          const suffix = pending.name !== undefined ? machineNameSuffix(pending.name) : '';
          process.stdout.write(`Approve this machine in Cairn: ${pending.url}${suffix}\n`);
          if (pending.code !== undefined) {
            process.stdout.write(`Approval code: ${pending.code}\n`);
          }
        }
      }
      process.stdout.write(
        daemon && isAlive(daemon.pid)
          ? `Running: pid ${daemon.pid} (since ${new Date(daemon.startedAt).toISOString()})\n`
          : 'Not running\n',
      );
      const serviceLine = serviceStatusLine(config.home);
      if (serviceLine !== null) process.stdout.write(`${serviceLine}\n`);
    });

  program
    .command('token')
    .description('Print the server access token and its location; --rotate writes a new one')
    .option('--rotate', 'write a new token to the token file ($CAIRN_HOME/token)')
    .action((opts: { rotate?: boolean }) => {
      const code = runTokenCommand(
        { rotate: opts.rotate === true, command: BRAND.runnerCommandName },
        { env: process.env, writeOut: (text) => process.stdout.write(text) },
      );
      if (code !== 0) process.exitCode = code;
    });

  program
    .command('password')
    .description('Set a new random sign-in password for the server on this machine and print it')
    .action(() => {
      const code = runPasswordCommand({
        env: process.env,
        writeOut: (text) => process.stdout.write(text),
        command: BRAND.runnerCommandName,
      });
      if (code !== 0) process.exitCode = code;
    });

  program
    .command('vnc-password')
    .description('Save, check, or clear the encrypted local macOS Screen Sharing VNC password')
    .argument('<action>', 'status | set | clear')
    .argument('[password]', 'VNC password when action is set')
    .action(async (action: string, password?: string) => {
      if (action === 'status') {
        process.stdout.write((await hasLocalVncPassword()) ? 'configured\n' : 'not configured\n');
        return;
      }
      if (action === 'clear') {
        await clearLocalVncPassword();
        process.stdout.write('cleared\n');
        return;
      }
      if (action === 'set') {
        const value = password ?? process.env.CAIRN_VNC_PASSWORD;
        if (!value) {
          process.stderr.write('Provide a VNC password argument or CAIRN_VNC_PASSWORD\n');
          process.exitCode = 1;
          return;
        }
        await saveLocalVncPassword({ password: value });
        process.stdout.write('saved\n');
        return;
      }
      process.stderr.write(`Unknown action: ${action}\n`);
      process.exitCode = 1;
    });

  program
    .command('macos-unlock')
    .description(
      'Save, check, or clear opt-in local macOS Keychain credentials for automatic ARD screen unlock',
    )
    .argument('<action>', 'status | set | clear')
    .argument('[password]', 'macOS login password when action is set')
    .option('--username <username>', 'macOS short username (defaults to current OS user)')
    .action(async (action: string, password: string | undefined, opts: { username?: string }) => {
      if (action === 'status') {
        const status = await getMacUnlockStatus();
        process.stdout.write(
          status.enabled ? `enabled (${status.username ?? ''})\n` : 'disabled\n',
        );
        return;
      }
      if (action === 'clear') {
        await clearMacUnlockCredentials();
        process.stdout.write('cleared from macOS Keychain\n');
        return;
      }
      if (action === 'set') {
        const value = password ?? process.env.CAIRN_MAC_UNLOCK_PASSWORD;
        if (!value) {
          process.stderr.write('Provide a password argument or CAIRN_MAC_UNLOCK_PASSWORD\n');
          process.exitCode = 1;
          return;
        }
        const saved = await saveMacUnlockCredentials({
          ...(opts.username !== undefined ? { username: opts.username } : {}),
          password: value,
        });
        process.stdout.write(`saved to macOS Keychain (${saved.username})\n`);
        return;
      }
      process.stderr.write(`Unknown action: ${action}\n`);
      process.exitCode = 1;
    });

  program
    .command('local-api')
    .description('Call the loopback Local scripts API using the local state files')
    .passThroughOptions()
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .helpOption(false)
    .argument('[args...]', 'Local API subcommand and arguments')
    .action(async (args: string[]) => {
      const code = await runLocalApiCommand(args, {
        command: BRAND.runnerCommandName,
        env: process.env,
        writeOut: (text) => process.stdout.write(text),
        writeErr: (text) => process.stderr.write(text),
      });
      if (code !== 0) process.exitCode = code;
    });

  program
    .command('doctor')
    .description('Check whether this machine is ready to run Cairn tasks')
    .option('--json', 'print the result as JSON')
    .action((opts: { json?: boolean }) => {
      const code = runDoctorCommand(opts, {
        env: realDoctorEnv(),
        writeOut: (text) => process.stdout.write(text),
      });
      if (code !== 0) process.exitCode = code;
    });

  program
    .command('version')
    .description('Print the daemon version')
    .action(() => {
      process.stdout.write(`${DAEMON_VERSION}\n`);
    });

  program
    .command('provider')
    .description('Provider management notice')
    .action(() => {
      process.stdout.write(`${PROVIDER_COMMAND_NOTICE}\n`);
    });

  const webTools = program
    .command('web-tools')
    .description('Public-web tools and optional platform channels');
  webTools
    .command('install')
    .description('Install or repair Scrapling HTTP fetching (no browsers)')
    .action(async () => {
      const { home } = loadDaemonConfig({});
      await ensureWebTools(home, (message) => process.stdout.write(`${message}\n`));
      if (!(await readScrapling(home))) process.exitCode = 1;
    });
  webTools
    .command('agent-reach')
    .description('Opt in to Agent Reach; leaves existing tools and logins untouched')
    .argument('[args...]', 'Agent Reach command, such as doctor or add <channel>')
    .option('--enable', 'install if missing and enable channel discovery')
    .option('--disable', 'disable discovery without uninstalling')
    .action(async (args: string[], opts: { enable?: boolean; disable?: boolean }) => {
      const { home } = loadDaemonConfig({});
      if (opts.enable && opts.disable) throw new Error('Choose --enable or --disable');
      if (opts.enable || opts.disable) await setAgentReachEnabled(home, opts.enable === true);
      if (args.length > 0) {
        process.stdout.write(await runAgentReach(home, args));
        return;
      }
      process.stdout.write(`Agent Reach: ${agentReachEnabled(home) ? 'enabled' : 'disabled'}\n`);
      if (opts.enable)
        process.stdout.write(
          `Restart the Runner. Then run ${BRAND.runnerCommandName} web-tools agent-reach doctor; add only the channel you need with ${BRAND.runnerCommandName} web-tools agent-reach add <channel> and follow its setup/login instructions. No channel is logged in automatically.\n`,
        );
      if (opts.disable)
        process.stdout.write(
          'Restart the Runner. Installed tools, skills and credentials were not removed.\n',
        );
    });

  program
    .command('discover')
    .description('Discover Cairn hosts on the local network via mDNS (_cairn._tcp.local.)')
    .option(
      '--timeout <ms>',
      'Discovery timeout in milliseconds',
      (raw: string): number => {
        const trimmed = raw.trim();
        if (!/^\d+$/.test(trimmed)) {
          throw new InvalidArgumentError('--timeout must be a positive integer.');
        }
        const parsed = Number.parseInt(trimmed, 10);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
          throw new InvalidArgumentError('--timeout must be a positive integer.');
        }
        return parsed;
      },
      1500,
    )
    .option('--json', 'Print discovered hosts as JSON')
    .action(async (opts: { timeout?: number; json?: boolean }) => {
      const hosts = await browseLanCairnHosts({
        timeoutMs: opts.timeout ?? 1500,
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ hosts }, null, 2)}\n`);
        return;
      }
      if (hosts.length === 0) {
        process.stdout.write('No Cairn hosts found on the local network.\n');
        return;
      }
      for (const host of hosts) {
        const ver = host.version ? ` v${host.version}` : '';
        process.stdout.write(`${host.hostName}  ${host.url}${ver}  (${host.instanceId})\n`);
      }
    });

  program
    .command('desktop-host', { hidden: true })
    .description('Start the authenticated loopback desktop host control service for native clients')
    .option('--no-boot', 'Do not auto-boot the active host on startup')
    .option('--local', "Run this computer's own server and runner, whichever host is active")
    .action(async (opts: { boot?: boolean; local?: boolean }) => {
      const parentPid = parentPidFromEnv(process.env);
      const entryPath = process.argv[1] ?? '';
      const runtimeVersion = desktopHostRuntimeVersion(
        DAEMON_VERSION,
        entryPath,
        process.env.CAIRN_LOCAL_SERVER_ENTRY,
      );
      let handleRef: Awaited<ReturnType<typeof startDesktopHostServer>> | null = null;
      const shutdown = createDesktopHostShutdown({
        close: () => handleRef?.close(),
      });
      const handle = await startDesktopHostServer({
        autoBoot: opts.boot !== false,
        localOnly: opts.local === true,
        parentPid,
        runtimeVersion,
        entryPath,
        onLifecycleShutdown: () => void shutdown(),
      });
      handleRef = handle;
      process.stdout.write(
        `${JSON.stringify({ event: 'ready', url: handle.url, port: handle.port, token: handle.token })}\n`,
      );
      process.once('SIGINT', () => void shutdown());
      process.once('SIGTERM', () => void shutdown());
    });

  return program;
}

function shouldLaunchSelfUpdateBootstrap(argv: readonly string[]): boolean {
  if (process.env.CAIRN_SELF_UPDATE_CHILD === '1') return false;
  const userArgs = argv.slice(2);
  const sub = userArgs[0];
  if (sub !== 'start') return false;
  return userArgs.includes('-f') || userArgs.includes('--foreground');
}

export { assertNoTokenInArgv };

async function runBootstrapSupervisor(argv: readonly string[]): Promise<number> {
  const attemptId = process.env[BOOTSTRAP_ENV.attempt] ?? '';
  const baseEntryPath = process.env[BOOTSTRAP_ENV.baseEntry] ?? '';
  const baseVersion = process.env[BOOTSTRAP_ENV.baseVersion] ?? '';
  const config = loadDaemonConfig({});
  followTerminalProxy(config.serverUrl);
  let confirmed = false;
  try {
    return await runSelfUpdateBootstrap({
      cairnHome: config.home,
      baseEntryPath,
      baseReleaseVersion: baseVersion === '' ? null : baseVersion,
      argv,
      env: process.env,
      supervisor: {
        id: process.env[BOOTSTRAP_ENV.id] ?? 'base',
        confirm: () => {
          if (confirmed || attemptId === '') return;
          confirmed = true;
          writeBootstrapConfirmation(config.home, attemptId);
        },
      },
    });
  } catch (error) {
    process.stderr.write(`bootstrap supervisor failed: ${String(error)}\n`);
    return BOOTSTRAP_INTERNAL_ERROR_EXIT_CODE;
  }
}

export async function main(argv: string[] = process.argv): Promise<void> {
  if (argv[2] === '--bootstrap-protocol') {
    process.stdout.write(`${BOOTSTRAP_PROTOCOL}\n`);
    return;
  }
  assertNoTokenInArgv(argv.slice(2));
  migrateLegacyRunnerWrapper();
  if (
    process.env[BOOTSTRAP_ENV.role] === BOOTSTRAP_SUPERVISOR_ROLE &&
    process.env.CAIRN_SELF_UPDATE_CHILD !== '1'
  ) {
    process.exitCode = await runBootstrapSupervisor(argv.slice(2));
    return;
  }
  if (shouldLaunchSelfUpdateBootstrap(argv) && process.argv[1]) {
    await ensureDaemonShellEnv();
    ensureStandardCliPathsInEnv();
    const config = loadDaemonConfig({});
    followTerminalProxy(config.serverUrl);
    const install = classifyRunnerInstall({
      cairnHome: config.home,
      scriptPath: process.argv[1],
      env: process.env,
    });
    const state = readSelfUpdateState(config.home);
    if (install.supported || state.activeVersion !== null || state.pending !== null) {
      const baseReleaseVersion = readRunnerReleaseVersion();
      const baseEntryPath = process.argv[1];
      const userArgv = argv.slice(2);
      process.exitCode = await runBootstrapShim({
        cairnHome: config.home,
        baseEntryPath,
        baseReleaseVersion,
        argv: userArgv,
        env: process.env,
        runBuiltin: () =>
          runSelfUpdateBootstrap({
            cairnHome: config.home,
            baseEntryPath,
            baseReleaseVersion,
            argv: userArgv,
            env: process.env,
            supervisor: { id: 'base', confirm: () => {} },
          }),
      });
      return;
    }
  }
  await buildProgram().parseAsync(argv);
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    const entryUrl = pathToFileURL(realpathSync(process.argv[1])).href;
    return process.platform === 'win32'
      ? import.meta.url.toLowerCase() === entryUrl.toLowerCase()
      : import.meta.url === entryUrl;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  process.title = 'cairn-runner';
  void main();
}

const ENROLL_WAIT_MS = 15_000;

async function printEnrollmentUrl(
  paths: StatePaths,
  serverUrl: string,
  name: string,
): Promise<void> {
  const pending = await pendingEnrollment(
    paths,
    serverUrl,
    ENROLL_WAIT_MS,
    sleep,
    () => Date.now(),
    name,
  );
  if (pending !== null) {
    process.stdout.write(
      `Approve this machine in Cairn: ${pending.url}${machineNameSuffix(name)}\n`,
    );
    if (pending.code !== undefined) {
      process.stdout.write(`Or enter approval code ${pending.code} in Add Runner.\n`);
    }
    return;
  }
  if (loadMachineJson(paths) !== null) return;
  process.stdout.write(
    `Waiting for enrollment link; run \`${BRAND.runnerCommandName} logs\` or \`${BRAND.runnerCommandName} status\` in a few seconds to view the approval link and code.\n`,
  );
}
