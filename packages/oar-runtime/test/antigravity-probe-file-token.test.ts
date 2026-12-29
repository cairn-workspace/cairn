import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { accountProbeEnvFor } from '../src/account-env.js';
import { probeAntigravityLocalPlan } from '../src/credentials.js';
import { resolveOarHarnessRuntime } from '../src/harness-registry.js';

const FUTURE_EXPIRY = '2099-01-01T00:00:00Z';
const PAST_EXPIRY = '2000-01-01T00:00:00Z';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface Fixture {
  readonly binDir: string;
  readonly fakeAgy: string;
  readonly logPath: string;
  readonly root: string;
}

function makeFixture(): Fixture {
  const root = makeTempDir('cairn-agy-file-token-');
  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  const logPath = join(root, 'agy-invocations.log');
  writeFileSync(logPath, '', 'utf8');
  const fakeAgy = join(binDir, 'agy');
  const script = `#!/bin/sh
printf 'HOME=%s|FORCE=%s|ARGS=%s\\n' "\${HOME-}" "\${AGY_CLI_FORCE_FILE_TOKEN_STORAGE-unset}" "$*" >> "$FAKE_AGY_LOG"

if [ "$1" = "models" ]; then
  if [ "\${FAKE_AGY_ALLOW_EMPTY-}" = "1" ]; then
    printf 'model-alpha\\n'
    exit 0
  fi
  tok="$HOME/.gemini/antigravity-cli/antigravity-oauth-token"
  if [ -f "$tok" ] && grep -q '"refresh_token"' "$tok"; then
    printf 'model-alpha\\n'
    exit 0
  fi
  printf 'Error: Please sign in to view available models.\\n' >&2
  exit 1
fi

if [ "$1" = "-p" ] && [ "$2" = "/usage" ]; then
  tok="$HOME/.gemini/antigravity-cli/antigravity-oauth-token"
  if [ ! -f "$tok" ] && [ "\${FAKE_AGY_ALLOW_EMPTY-}" != "1" ]; then
    printf 'Waiting for authentication (timeout 60s)...\\n' >&2
    sleep 10
    exit 1
  fi
  printf '%s\\n' '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Group Alpha","buckets":[{"id":"b1","name":"Five Hour","window":"5h","remaining_fraction":0.75}]}]}}}'
  exit 0
fi

if [ "$1" = "acp" ]; then
  if [ "\${FAKE_ACP_EXIT_NOW-}" = "1" ]; then
    exit 1
  fi
  while IFS= read -r line; do
    case "$line" in
      *'"id":1'*) printf '%s\\n' '{"jsonrpc":"2.0","id":1,"result":{"agentCapabilities":{"_meta":{"antigravity":{"tier":true}}},"authMethods":[{"id":"terminal-login"}]}}' ;;
      *'"id":2'*) printf '%s\\n' '{"jsonrpc":"2.0","id":2,"result":{"_meta":{"antigravity":{"tier":{"name":"Test Tier"}}}}}' ;;
    esac
  done
  exit 0
fi

exit 0
`;
  writeFileSync(fakeAgy, script, { mode: 0o755 });
  return { binDir, fakeAgy, logPath, root };
}

function writeTokenFile(
  home: string,
  payload: unknown,
  filename = 'antigravity-oauth-token',
): string {
  const dir = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = join(dir, filename);
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  writeFileSync(filePath, raw, { mode: 0o600 });
  return filePath;
}

function tokenPayload(email: string, refreshToken: string, expiry = FUTURE_EXPIRY) {
  return {
    token: {
      access_token: `ya29.synthetic-${refreshToken}`,
      token_type: 'Bearer',
      refresh_token: refreshToken,
      expiry,
      expires_in: 3600,
    },
    auth_method: 'consumer',
    id_token_email: email,
  };
}

function isolatedEnv(home: string, logPath: string, extra: Record<string, string> = {}) {
  return {
    HOME: home,
    GEMINI_HOME: join(home, '.gemini'),
    FAKE_AGY_LOG: logPath,
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    ...extra,
  };
}

function readLog(logPath: string): string[] {
  const raw = readFileSync(logPath, 'utf8');
  return raw.trim() === '' ? [] : raw.trim().split('\n');
}

function requireReaders(rt: ReturnType<typeof resolveOarHarnessRuntime>) {
  if (!rt.accountUsage || !rt.authStatus || !rt.listModels) {
    throw new Error(
      'expected Antigravity runtime to expose accountUsage, authStatus, and listModels',
    );
  }
  return { accountUsage: rt.accountUsage, authStatus: rt.authStatus, listModels: rt.listModels };
}

describe('Antigravity file-token probe contracts (#8066)', () => {
  test('forces AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 on isolated HOME queries when omitted or overridden, keeping sibling dirs untouched', async () => {
    const fx = makeFixture();
    const cairnHome = join(fx.root, 'cairn-home');
    const envA = accountProbeEnvFor(cairnHome, 'antigravity', 'acct_alpha');
    const envB = accountProbeEnvFor(cairnHome, 'antigravity', 'acct_beta');
    const homeA = envA.HOME;
    const homeB = envB.HOME;
    if (!homeA || !homeB) throw new Error('expected isolated HOME for accounts');
    writeTokenFile(homeA, tokenPayload('alpha@example.invalid', 'rt-alpha'));
    writeTokenFile(homeB, tokenPayload('beta@example.invalid', 'rt-beta'));

    const rt = resolveOarHarnessRuntime('antigravity');
    const readers = requireReaders(rt);
    const inst = {
      kind: 'available',
      via: 'executable',
      command: fx.fakeAgy,
      version: '1.6.5',
    } as const;

    const omittedEnv: Record<string, string> = isolatedEnv(homeA, fx.logPath);
    delete omittedEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
    const authA = await readers.authStatus(inst, { env: omittedEnv, timeoutMs: 8_000 });
    expect(authA.kind).toBe('logged_in');
    const linesAfterA = readLog(fx.logPath);
    expect(linesAfterA.length).toBeGreaterThan(0);
    for (const line of linesAfterA) {
      expect(line).toContain(`HOME=${homeA}|FORCE=1|`);
    }

    writeFileSync(fx.logPath, '', 'utf8');
    const usageB = await readers.accountUsage(inst, {
      env: { ...isolatedEnv(homeB, fx.logPath), AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '0' },
      timeoutMs: 8_000,
    });
    expect(usageB.kind).toBe('available');
    if (usageB.kind === 'available') {
      expect(usageB.email).toBe('beta@example.invalid');
      expect(usageB.windows.length).toBe(1);
    }
    const linesB = readLog(fx.logPath);
    expect(linesB.length).toBeGreaterThan(0);
    for (const line of linesB) {
      expect(line).toContain(`HOME=${homeB}|FORCE=1|`);
      expect(line).not.toContain(homeA);
    }
    expect(
      readFileSync(join(homeA, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8'),
    ).toContain('rt-alpha');
  });

  test('token-less isolated HOME spawns zero agy for usage and auth status while sibling B still probes (sibling negative control)', async () => {
    const fx = makeFixture();
    const homeA = join(fx.root, 'acct-A');
    const homeB = join(fx.root, 'acct-B');
    mkdirSync(join(homeA, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 });
    writeTokenFile(homeB, tokenPayload('beta@example.invalid', 'rt-beta'));

    const rt = resolveOarHarnessRuntime('antigravity');
    const readers = requireReaders(rt);
    const inst = {
      kind: 'available',
      via: 'executable',
      command: fx.fakeAgy,
      version: '1.6.5',
    } as const;

    const usageA = await readers.accountUsage(inst, {
      env: isolatedEnv(homeA, fx.logPath),
      timeoutMs: 6_000,
    });
    expect(usageA).toEqual({ kind: 'reauth_required', reason: 'not_authenticated' });
    expect(readLog(fx.logPath)).toEqual([]);

    const authA = await readers.authStatus(inst, {
      env: isolatedEnv(homeA, fx.logPath),
      timeoutMs: 6_000,
    });
    expect(authA.kind).toBe('logged_out');
    expect(readLog(fx.logPath)).toEqual([]);

    // Sibling B is unaffected by A's missing credential and only touches its own HOME.
    const usageB = await readers.accountUsage(inst, {
      env: isolatedEnv(homeB, fx.logPath),
      timeoutMs: 6_000,
    });
    expect(usageB.kind).toBe('available');
    const linesB = readLog(fx.logPath);
    expect(linesB.length).toBeGreaterThan(0);
    for (const line of linesB) {
      expect(line).toContain(`HOME=${homeB}|FORCE=1|`);
      expect(line).not.toContain(homeA);
    }
    expect(existsSync(join(homeA, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'))).toBe(
      false,
    );
  });

  test('gate checks the exact plain token file agy reads in file mode and token.refresh_token, ignoring expired access tokens', async () => {
    const fx = makeFixture();
    const rt = resolveOarHarnessRuntime('antigravity');
    const readers = requireReaders(rt);
    const inst = {
      kind: 'available',
      via: 'executable',
      command: fx.fakeAgy,
      version: '1.6.5',
    } as const;

    const cases: Array<{ label: string; setup: (home: string) => void }> = [
      {
        label: 'unified filename only (not read by agy in force-file mode)',
        setup: (home) =>
          writeTokenFile(
            home,
            tokenPayload('unified@example.invalid', 'rt-unified'),
            'antigravity-oauth-token-unified',
          ),
      },
      {
        label: 'missing refresh_token key',
        setup: (home) => writeTokenFile(home, { token: { access_token: 'ya29.only-access' } }),
      },
      {
        label: 'blank refresh_token',
        setup: (home) => writeTokenFile(home, tokenPayload('blank@example.invalid', '   ')),
      },
      {
        label: 'malformed JSON file',
        setup: (home) => writeTokenFile(home, '{not-valid-json'),
      },
    ];

    for (const [i, c] of cases.entries()) {
      const home = join(fx.root, `edge-${i}`);
      mkdirSync(home, { recursive: true, mode: 0o700 });
      c.setup(home);
      writeFileSync(fx.logPath, '', 'utf8');

      const usage = await readers.accountUsage(inst, {
        env: isolatedEnv(home, fx.logPath),
        timeoutMs: 5_000,
      });
      expect(usage, c.label).toEqual({ kind: 'reauth_required', reason: 'not_authenticated' });
      expect(readLog(fx.logPath), c.label).toEqual([]);
    }

    // Expired access token with a non-empty refresh_token must NOT be filtered by the gate.
    const homeFresh = join(fx.root, 'expired-access');
    writeTokenFile(homeFresh, tokenPayload('expired@example.invalid', 'rt-expired', PAST_EXPIRY));
    writeFileSync(fx.logPath, '', 'utf8');
    const usageExpired = await readers.accountUsage(inst, {
      env: isolatedEnv(homeFresh, fx.logPath),
      timeoutMs: 6_000,
    });
    expect(usageExpired.kind).toBe('available');
    const linesExpired = readLog(fx.logPath);
    expect(linesExpired.length).toBeGreaterThan(0);
    for (const line of linesExpired) {
      expect(line).toContain('FORCE=1|');
    }
  });

  test('never mutates caller env objects and keeps sibling results isolated under concurrent queries', async () => {
    const fx = makeFixture();
    const rt = resolveOarHarnessRuntime('antigravity');
    const readers = requireReaders(rt);
    const inst = {
      kind: 'available',
      via: 'executable',
      command: fx.fakeAgy,
      version: '1.6.5',
    } as const;

    const homeA = join(fx.root, 'concurrent-A');
    const homeB = join(fx.root, 'concurrent-B');
    writeTokenFile(homeA, tokenPayload('a-conc@example.invalid', 'rt-a-conc'));
    writeTokenFile(homeB, tokenPayload('b-conc@example.invalid', 'rt-b-conc'));

    const frozenEnvB = Object.freeze(isolatedEnv(homeB, fx.logPath));
    const frozenEnvMissing = Object.freeze(
      isolatedEnv(join(fx.root, 'concurrent-missing'), fx.logPath),
    );

    const results = await Promise.all([
      readers.accountUsage(inst, { env: frozenEnvB, timeoutMs: 8_000 }),
      readers.accountUsage(inst, { env: frozenEnvMissing, timeoutMs: 8_000 }),
      readers.accountUsage(inst, { env: frozenEnvB, timeoutMs: 8_000 }),
    ]);
    expect(results[0]?.kind).toBe('available');
    expect(results[1]).toEqual({ kind: 'reauth_required', reason: 'not_authenticated' });
    expect(results[2]?.kind).toBe('available');
    if (results[0]?.kind === 'available' && results[2]?.kind === 'available') {
      expect(results[0].email).toBe('b-conc@example.invalid');
      expect(results[2].email).toBe('b-conc@example.invalid');
    }
    expect('AGY_CLI_FORCE_FILE_TOKEN_STORAGE' in frozenEnvB).toBe(false);
  });

  test('host HOME queries keep host keychain login behavior (neither force-file nor local-file gate applied)', async () => {
    const fx = makeFixture();
    const rt = resolveOarHarnessRuntime('antigravity');
    const readers = requireReaders(rt);
    const inst = {
      kind: 'available',
      via: 'executable',
      command: fx.fakeAgy,
      version: '1.6.5',
    } as const;

    const env = {
      HOME: homedir(),
      FAKE_AGY_LOG: fx.logPath,
      FAKE_AGY_ALLOW_EMPTY: '1',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    };
    const auth = await readers.authStatus(inst, { env, timeoutMs: 8_000 });
    expect(auth.kind).toBe('logged_in');
    const usage = await readers.accountUsage(inst, { env, timeoutMs: 8_000 });
    expect(usage.kind).toBe('available');
    const lines = readLog(fx.logPath);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).toContain('FORCE=unset|');
    }
  });

  test('probeAntigravityLocalPlan and listModels pass AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 to spawned agy', async () => {
    const fx = makeFixture();
    const isolatedHome = join(fx.root, 'plan-home');
    mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });

    const plan = await probeAntigravityLocalPlan(
      fx.fakeAgy,
      isolatedEnv(isolatedHome, fx.logPath, { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '0' }),
      { timeoutMs: 4_000 },
    );
    expect(plan).toBe('Test Tier');
    const planLines = readLog(fx.logPath);
    expect(planLines.length).toBeGreaterThan(0);
    for (const line of planLines) {
      expect(line).toContain('FORCE=1|ARGS=acp');
    }

    writeFileSync(fx.logPath, '', 'utf8');
    const rt = resolveOarHarnessRuntime('antigravity');
    const readers = requireReaders(rt);
    await readers
      .listModels(
        { kind: 'available', via: 'executable', command: fx.fakeAgy, version: '1.6.5' },
        {
          env: {
            ...isolatedEnv(isolatedHome, fx.logPath),
            FAKE_ACP_EXIT_NOW: '1',
          },
          timeoutMs: 4_000,
        },
      )
      .catch(() => undefined);
    const modelLines = readLog(fx.logPath);
    expect(modelLines.length).toBeGreaterThan(0);
    for (const line of modelLines) {
      expect(line).toContain('FORCE=1|');
    }
  });
});
