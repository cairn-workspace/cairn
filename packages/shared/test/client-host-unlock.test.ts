import { describe, expect, test } from 'vitest';
import {
  createMacosUnlockAdapter,
  type KeychainRunnerInput,
  type KeychainRunnerResult,
  MACOS_SECURITY_BIN,
  MACOS_UNLOCK_KEYCHAIN_ACCOUNT,
  MACOS_UNLOCK_KEYCHAIN_SERVICE,
  quoteSecurityArg,
  redactSecrets,
} from '../src/node/client-host/unlock.js';

function createFakeKeychainRunner() {
  const store = new Map<string, string>();
  const calls: KeychainRunnerInput[] = [];

  function parseInteractiveAdd(stdin: string): {
    account: string;
    service: string;
    secret: string;
  } {
    const match = stdin.match(
      /^add-generic-password -U -a "((?:\\.|[^"\\])*)" -s "((?:\\.|[^"\\])*)" -w "((?:\\.|[^"\\])*)"\n$/,
    );
    if (!match) {
      throw new Error(`unexpected interactive command: ${stdin}`);
    }
    const unquote = (raw: string) => raw.replaceAll('\\"', '"').replaceAll('\\\\', '\\');
    return {
      account: unquote(match[1] ?? ''),
      service: unquote(match[2] ?? ''),
      secret: unquote(match[3] ?? ''),
    };
  }

  async function runner(input: KeychainRunnerInput): Promise<KeychainRunnerResult> {
    calls.push(input);
    const [subcommand] = input.args;
    if (subcommand === '-i') {
      const parsed = parseInteractiveAdd(input.stdin ?? '');
      store.set(`${parsed.service}\0${parsed.account}`, parsed.secret);
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    }
    if (subcommand === 'find-generic-password') {
      const account = input.args[input.args.indexOf('-a') + 1] ?? '';
      const service = input.args[input.args.indexOf('-s') + 1] ?? '';
      const found = store.get(`${service}\0${account}`);
      if (found === undefined) {
        return {
          ok: false,
          exitCode: 44,
          stdout: '',
          stderr: 'security: SecKeychainSearchCopyNext: item not found',
        };
      }
      return { ok: true, exitCode: 0, stdout: `${found}\n`, stderr: '' };
    }
    if (subcommand === 'delete-generic-password') {
      const account = input.args[input.args.indexOf('-a') + 1] ?? '';
      const service = input.args[input.args.indexOf('-s') + 1] ?? '';
      const existed = store.delete(`${service}\0${account}`);
      return {
        ok: existed,
        exitCode: existed ? 0 : 44,
        stdout: '',
        stderr: existed ? '' : 'not found',
      };
    }
    return { ok: false, exitCode: 2, stdout: '', stderr: 'unknown subcommand' };
  }

  return { runner, calls, store };
}

describe('client-host macOS Keychain unlock adapter', () => {
  test('reports unsupported on non-macOS platforms and rejects save', async () => {
    const fake = createFakeKeychainRunner();
    const adapter = createMacosUnlockAdapter({
      platform: 'linux',
      env: { USER: 'linuxuser' },
      runner: fake.runner,
    });

    await expect(adapter.status()).resolves.toEqual({
      supported: false,
      enabled: false,
      username: null,
      defaultUsername: null,
    });
    await expect(adapter.save({ username: 'alice', password: 'secret' })).rejects.toThrow(
      'macOS Keychain auto-unlock is only supported on macOS',
    );
    await expect(adapter.clear()).resolves.toEqual({
      supported: false,
      enabled: false,
      username: null,
      defaultUsername: null,
    });
    expect(fake.calls).toHaveLength(0);
  });

  test('saves via /usr/bin/security -i stdin without exposing secret in argv and supports status/clear round-trip', async () => {
    const fake = createFakeKeychainRunner();
    const adapter = createMacosUnlockAdapter({
      platform: 'darwin',
      env: { USER: 'defaultmac' },
      runner: fake.runner,
    });

    expect(await adapter.status()).toEqual({
      supported: true,
      enabled: false,
      username: null,
      defaultUsername: 'defaultmac',
    });

    const complexPassword = 's297-Test#"Pw\\99';
    const saved = await adapter.save({ username: ' testuser ', password: complexPassword });
    expect(saved).toEqual({
      supported: true,
      enabled: true,
      username: 'testuser',
      defaultUsername: 'defaultmac',
    });

    const saveCall = fake.calls.find((call) => call.args[0] === '-i');
    expect(saveCall?.command).toBe(MACOS_SECURITY_BIN);
    expect(saveCall?.args).toEqual(['-i']);
    expect(saveCall?.args.join(' ')).not.toContain(complexPassword);
    expect(saveCall?.stdin).toContain(MACOS_UNLOCK_KEYCHAIN_SERVICE);
    expect(saveCall?.stdin).toContain(MACOS_UNLOCK_KEYCHAIN_ACCOUNT);

    expect(await adapter.status()).toEqual({
      supported: true,
      enabled: true,
      username: 'testuser',
      defaultUsername: 'defaultmac',
    });
    expect(await adapter.clear()).toEqual({
      supported: true,
      enabled: false,
      username: null,
      defaultUsername: 'defaultmac',
    });
  });

  test('falls back to USER env var and rejects empty password or missing username', async () => {
    const fake = createFakeKeychainRunner();
    const adapter = createMacosUnlockAdapter({
      platform: 'darwin',
      env: { USER: 'envuser' },
      runner: fake.runner,
    });

    await expect(adapter.save({ password: '' })).rejects.toThrow(
      'macOS unlock password must not be empty',
    );
    expect((await adapter.save({ password: 'valid-password' })).username).toBe('envuser');

    const noUserAdapter = createMacosUnlockAdapter({
      platform: 'darwin',
      env: {},
      runner: fake.runner,
    });
    await expect(noUserAdapter.save({ username: '   ', password: 'pw' })).rejects.toThrow(
      'macOS username could not be resolved',
    );
  });

  test('redacts secret values from stderr when /usr/bin/security fails', async () => {
    const secret = 'SuperSecret#Pass"42\\x';
    const adapter = createMacosUnlockAdapter({
      platform: 'darwin',
      env: { USER: 'alice' },
      runner: async () => ({
        ok: false,
        exitCode: 1,
        stdout: '',
        stderr: `security: failed to add password ${secret} in payload ${JSON.stringify({ v: 1, username: 'alice', password: secret })}`,
      }),
    });

    let caughtMessage = '';
    try {
      await adapter.save({ username: 'alice', password: secret });
    } catch (error) {
      caughtMessage = error instanceof Error ? error.message : String(error);
    }

    expect(caughtMessage).toContain('[REDACTED]');
    expect(caughtMessage).not.toContain(secret);
    expect(caughtMessage).not.toContain(JSON.stringify(secret));
  });

  test('handles corrupt keychain JSON safely and rejects newline injection', async () => {
    const adapter = createMacosUnlockAdapter({
      platform: 'darwin',
      env: { USER: 'alice' },
      runner: async () => ({
        ok: true,
        exitCode: 0,
        stdout: JSON.stringify({ v: 1, username: 'alice', password: '' }),
        stderr: '',
      }),
    });

    await expect(adapter.status()).resolves.toEqual({
      supported: true,
      enabled: false,
      username: null,
      defaultUsername: 'alice',
    });

    expect(() => quoteSecurityArg('bad\ncommand')).toThrow('must not contain newline');
    expect(quoteSecurityArg('a"b\\c')).toBe('"a\\"b\\\\c"');
    const redacted = redactSecrets('err token="my\\"pw" raw=my"pw', ['my"pw']);
    expect(redacted).not.toContain('my"pw');
    expect(redacted).not.toContain('my\\"pw');
  });
});
