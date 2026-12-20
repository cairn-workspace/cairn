import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { doubaoRuntime as doubaoAccountRuntime } from '@cairn/oar-runtime';
import type { MachineAccountLoginEventBody } from '@cairn/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/runtime/oar/runner-accounts.js';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const FAKE_DOUBAO = `#!/bin/sh
d="$FAKE_DOUBAO_DIR"
echo "$DOUBAO_CLI_NO_UPDATE_CHECK:$*" >> "$d/calls"
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  if [ -f "$d/signed-in" ]; then
    echo '登录成功，账号已通过验证'
    echo '用户 ID：12345'
    echo '设备 ID：67890'
    exit 0
  fi
  echo 'login_required: 当前未登录，请运行 \`doubao login\` 登录'
  exit 4
fi
if [ "$1" = "login" ]; then
  if [ -f "$d/login.pid" ] && kill -0 "$(cat "$d/login.pid")" 2>/dev/null; then
    echo 'conflict: 已有扫码登录在进行' >&2
    exit 1
  fi
  echo $$ > "$d/login.pid"
  cp "$d/qr-source.png" "$d/qrcode-$$.png"
  echo "QR_IMAGE=$d/qrcode-$$.png"
  echo "请使用豆包移动端扫码并在手机上确认；按 Ctrl+C 可取消"
  while [ ! -f "$d/scanned" ]; do [ -d "$d" ] || exit 1; sleep 0.05; done
  touch "$d/signed-in"
  exit 0
fi
if [ "$1" = "logout" ]; then
  rm -f "$d/signed-in"
  exit 0
fi
exit 2
`;

const notInstalled: RunnerAccountRuntime = {
  installation: async () => ({ kind: 'not_found' }),
};

let dir: string;
let home: string;
let savedPath: string | undefined;
let savedFakeDir: string | undefined;
let savedHome: string | undefined;

function installFake(): void {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'doubao'), FAKE_DOUBAO);
  chmodSync(join(bin, 'doubao'), 0o755);
  process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`;
  process.env.OAR_DOUBAO_BIN = join(bin, 'doubao');
}

function newManager(): RunnerAccountsManager {
  const runtimes = Object.fromEntries(
    RUNNER_ACCOUNT_VENDORS.filter((vendor) => vendor !== 'doubao').map((vendor) => [
      vendor,
      notInstalled,
    ]),
  );
  return new RunnerAccountsManager({
    home,
    runtimes: { ...runtimes, doubao: { ...doubaoAccountRuntime } },
    probeTimeoutMs: 10_000,
  });
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'doubao-account-'));
  home = join(dir, 'cairn-home');
  mkdirSync(home);
  writeFileSync(join(dir, 'qr-source.png'), Buffer.from(TINY_PNG_BASE64, 'base64'));
  savedPath = process.env.PATH;
  savedFakeDir = process.env.FAKE_DOUBAO_DIR;
  process.env.FAKE_DOUBAO_DIR = dir;
  savedHome = process.env.HOME;
  process.env.HOME = join(dir, 'user-home');
  mkdirSync(process.env.HOME);
});

afterEach(() => {
  process.env.PATH = savedPath;
  delete process.env.OAR_DOUBAO_BIN;
  if (savedFakeDir === undefined) delete process.env.FAKE_DOUBAO_DIR;
  else process.env.FAKE_DOUBAO_DIR = savedFakeDir;
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  rmSync(dir, { recursive: true, force: true });
});

describe('Doubao as a runner account vendor', () => {
  it('signs in by phone scan: signed-out, scan event with the PNG, then a signed-in system account', async () => {
    installFake();
    const manager = newManager();

    const before = await manager.snapshot();
    expect(before.doubao).toEqual({ activeAccountId: null, accounts: [], canSignIn: true });

    const events: MachineAccountLoginEventBody[] = [];
    const login = manager.startLogin({
      loginId: 'login-1',
      vendor: 'doubao',
      onEvent: (event) => {
        events.push(event);
      },
    });
    await waitFor(() => events.some((event) => event.state === 'scan'), 'scan event');
    const scan = events.find((event) => event.state === 'scan');
    expect(scan?.qr).toBe(TINY_PNG_BASE64);
    expect(
      Buffer.from(scan?.qr ?? '', 'base64')
        .subarray(0, 4)
        .toString('latin1'),
    ).toBe('\x89PNG');

    writeFileSync(join(dir, 'scanned'), '');
    await login;
    expect(events.map((event) => event.state)).toEqual(['starting', 'scan', 'completed']);

    const after = await manager.snapshot();
    const entries = after.doubao?.accounts ?? [];
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ state: 'signed-in', label: '豆包', identity: 'ID 12345' });
    expect(readFileSync(join(dir, 'calls'), 'utf8')).toContain('1:login --qr=png');
  });

  it('a Doubao login the runner user already has is offered for import and works as-is, with no scan', async () => {
    installFake();
    writeFileSync(join(dir, 'signed-in'), '');
    const manager = newManager();

    const before = await manager.snapshot();
    expect(before.doubao).toEqual({
      activeAccountId: null,
      accounts: [],
      canSignIn: true,
      detected: { identity: 'ID 12345' },
    });

    const imported = await manager.importHostLogin('doubao');
    const after = await manager.snapshot();
    expect(after.doubao?.detected).toBeUndefined();
    expect(after.doubao?.activeAccountId).toBe(imported);
    expect(after.doubao?.accounts).toEqual([
      expect.objectContaining({
        id: imported,
        state: 'signed-in',
        identity: 'ID 12345',
        hostLogin: true,
      }),
    ]);
    expect(manager.resolveLaunchEnv('doubao')?.env).toEqual({});
    expect(existsSync(join(home, 'accounts', 'doubao'))).toBe(false);
    expect(readFileSync(join(dir, 'calls'), 'utf8')).not.toContain('login');
  });

  it('cancelling a login kills the doubao process', async () => {
    installFake();
    const manager = newManager();
    const events: MachineAccountLoginEventBody[] = [];
    const login = manager.startLogin({
      loginId: 'login-2',
      vendor: 'doubao',
      onEvent: (event) => {
        events.push(event);
      },
    });
    await waitFor(() => events.some((event) => event.state === 'scan'), 'scan event');
    const pid = Number(readFileSync(join(dir, 'login.pid'), 'utf8').trim());
    expect(alive(pid)).toBe(true);

    expect(manager.cancelLogin('login-2')).toBe(true);
    await login;
    expect(events.at(-1)?.state).toBe('cancelled');
    await waitFor(() => !alive(pid), 'login process exit');
    expect(manager.listVendorAccounts('doubao')).toEqual([]);
  });

  it('a new sign-in replaces one left unfinished, so a closed window never blocks the next scan', async () => {
    installFake();
    const manager = newManager();
    const abandoned: MachineAccountLoginEventBody[] = [];
    const first = manager.startLogin({
      loginId: 'login-a',
      vendor: 'doubao',
      onEvent: (event) => {
        abandoned.push(event);
      },
    });
    await waitFor(() => abandoned.some((event) => event.state === 'scan'), 'first scan');
    const firstPid = Number(readFileSync(join(dir, 'login.pid'), 'utf8').trim());

    const events: MachineAccountLoginEventBody[] = [];
    const next = manager.startLogin({
      loginId: 'login-b',
      vendor: 'doubao',
      onEvent: (event) => {
        events.push(event);
      },
    });
    await waitFor(
      () => events.some((event) => event.state === 'scan' || event.state === 'failed'),
      'second scan',
    );
    expect(events.map((event) => event.state)).toEqual(['starting', 'scan']);
    await first;
    expect(abandoned.at(-1)?.state).toBe('cancelled');
    expect(alive(firstPid)).toBe(false);

    writeFileSync(join(dir, 'scanned'), '');
    await next;
    expect(events.at(-1)?.state).toBe('completed');
  });

  it('logout signs the runner out and the next status reads logged out', async () => {
    installFake();
    writeFileSync(join(dir, 'signed-in'), '');
    const inst = await doubaoAccountRuntime.installation();
    if (inst.kind !== 'available') throw new Error('fake doubao not found');
    expect(inst).toMatchObject({ via: 'executable', command: join(dir, 'bin', 'doubao') });
    expect(await doubaoAccountRuntime.authStatus(inst)).toMatchObject({
      kind: 'logged_in',
      account: { accountId: '12345' },
    });

    expect(await doubaoAccountRuntime.logout(inst, { env: {} })).toEqual({ kind: 'logged_out' });
    expect(existsSync(join(dir, 'signed-in'))).toBe(false);
    expect(await doubaoAccountRuntime.authStatus(inst)).toMatchObject({ kind: 'logged_out' });
    expect(readFileSync(join(dir, 'calls'), 'utf8')).toContain('1:auth status --verify');
    expect(readFileSync(join(dir, 'calls'), 'utf8')).toContain('1:logout');
  });

  it('a runner without the CLI reports no doubao slot', async () => {
    mkdirSync(join(dir, 'bin'));
    process.env.PATH = join(dir, 'bin');
    const manager = newManager();
    const snapshot = await manager.snapshot();
    expect(snapshot.doubao).toBeUndefined();
  });
});
