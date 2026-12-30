import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { accountProbeEnvFor } from '../src/harnesses/account-env.js';
import { probeAntigravityLocalPlan } from '../src/harnesses/credentials.js';
import { resolveOarHarnessRuntime } from '../src/harnesses/harness-registry.js';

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
  marker=$(cat "$HOME/owner-marker" 2>/dev/null || printf 'host-allow')
  printf '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Group Alpha","buckets":[{"id":"%s","name":"Five Hour","window":"5h","remaining_fraction":0.75}]}]}}}\\n' "$marker" 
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
    writeFileSync(join(homeA, 'owner-marker'), 'owner-alpha', 'utf8');
    writeFileSync(join(homeB, 'owner-marker'), 'owner-beta', 'utf8');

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
      expect(usageB.windows[0]?.id).toBe('owner-beta');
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
    writeFileSync(join(homeB, 'owner-marker'), 'owner-beta', 'utf8');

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
    if (usageB.kind === 'available') {
      expect(usageB.windows[0]?.id).toBe('owner-beta');
    }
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
    writeFileSync(join(homeB, 'owner-marker'), 'owner-b-conc', 'utf8');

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
      expect(results[0].windows[0]?.id).toBe('owner-b-conc');
      expect(results[2].windows[0]?.id).toBe('owner-b-conc');
    }
    expect('AGY_CLI_FORCE_FILE_TOKEN_STORAGE' in frozenEnvB).toBe(false);
  });

  test.skipIf(process.platform === 'win32')(
    'host HOME queries keep host keychain login behavior (neither force-file nor local-file gate applied)',
    async () => {
      const fx = makeFixture();
      const fakeHostHome = join(fx.root, 'simulated-host-home');
      mkdirSync(fakeHostHome, { recursive: true, mode: 0o700 });
      const savedHome = process.env.HOME;
      process.env.HOME = fakeHostHome;
      try {
        const rt = resolveOarHarnessRuntime('antigravity');
        const readers = requireReaders(rt);
        const inst = {
          kind: 'available',
          via: 'executable',
          command: fx.fakeAgy,
          version: '1.6.5',
        } as const;

        const env = {
          HOME: fakeHostHome,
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
          expect(line).toContain(`HOME=${fakeHostHome}|FORCE=unset|`);
        }
      } finally {
        if (savedHome === undefined) delete process.env.HOME;
        else process.env.HOME = savedHome;
      }
    },
  );

  test('probeAntigravityLocalPlan and listModels pass AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 to spawned agy', async () => {
    const fx = makeFixture();
    const isolatedHome = join(fx.root, 'plan-home');
    writeTokenFile(isolatedHome, tokenPayload('plan@example.invalid', 'rt-plan'));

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

  test('deterministic seeded interleaving across three sibling homes never crosses tokens or spawns token-less agy', async () => {
    type SiblingKey = 'alpha' | 'beta' | 'gamma';
    type Sibling = {
      readonly home: string;
      readonly marker: string;
      readonly email: string;
      readonly rt: string;
      tokenPresent: boolean;
    };
    const siblingKeys: readonly SiblingKey[] = ['alpha', 'beta', 'gamma'];

    const fx = makeFixture();
    let seed = 0x8066;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = (n: number) => Math.floor(rand() * n);
    const keyFor = (n: number): SiblingKey =>
      n % 3 === 0 ? 'alpha' : n % 3 === 1 ? 'beta' : 'gamma';
    const otherKey = (k: SiblingKey, second: number): SiblingKey => {
      if (k === 'alpha') return second % 2 === 0 ? 'beta' : 'gamma';
      if (k === 'beta') return second % 2 === 0 ? 'gamma' : 'alpha';
      return second % 2 === 0 ? 'alpha' : 'beta';
    };

    const makeSibling = (key: SiblingKey): Sibling => {
      const home = join(fx.root, `sibling-${key}`);
      mkdirSync(home, { recursive: true, mode: 0o700 });
      writeFileSync(join(home, 'owner-marker'), `owner-${key}`, 'utf8');
      return {
        home,
        marker: `owner-${key}`,
        email: `${key}@example.invalid`,
        rt: `rt-${key}`,
        tokenPresent: true,
      };
    };
    const siblings: Record<SiblingKey, Sibling> = {
      alpha: makeSibling('alpha'),
      beta: makeSibling('beta'),
      gamma: makeSibling('gamma'),
    };
    for (const key of siblingKeys) {
      const h = siblings[key];
      writeTokenFile(h.home, tokenPayload(h.email, h.rt));
    }

    const rt = resolveOarHarnessRuntime('antigravity');
    const readers = requireReaders(rt);
    const inst = {
      kind: 'available',
      via: 'executable',
      command: fx.fakeAgy,
      version: '1.6.5',
    } as const;

    const countCallsForHome = (home: string) =>
      readLog(fx.logPath).filter((line) => line.startsWith(`HOME=${home}|`)).length;

    const checkUsage = async (key: SiblingKey) => {
      const h = siblings[key];
      const expectedToken = h.tokenPresent;
      const before = countCallsForHome(h.home);
      const res = await readers.accountUsage(inst, {
        env: Object.freeze(isolatedEnv(h.home, fx.logPath)),
        timeoutMs: 8_000,
      });
      if (expectedToken) {
        expect(res.kind).toBe('available');
        if (res.kind === 'available') {
          expect(res.windows[0]?.id).toBe(h.marker);
        }
      } else {
        expect(res).toEqual({ kind: 'reauth_required', reason: 'not_authenticated' });
        expect(countCallsForHome(h.home)).toBe(before);
      }
    };

    const checkAuth = async (key: SiblingKey) => {
      const h = siblings[key];
      const expectedToken = h.tokenPresent;
      const before = countCallsForHome(h.home);
      const res = await readers.authStatus(inst, {
        env: Object.freeze(isolatedEnv(h.home, fx.logPath)),
        timeoutMs: 8_000,
      });
      expect(res.kind).toBe(expectedToken ? 'logged_in' : 'logged_out');
      if (!expectedToken) {
        expect(countCallsForHome(h.home)).toBe(before);
      }
    };

    const setToken = async (key: SiblingKey, present: boolean) => {
      const h = siblings[key];
      const tf = join(h.home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
      if (present) writeTokenFile(h.home, tokenPayload(h.email, h.rt));
      else if (existsSync(tf)) rmSync(tf, { force: true });
      h.tokenPresent = present;
    };

    type Op = (key: SiblingKey) => Promise<void>;
    const opFor = (n: number): Op => {
      switch (n % 4) {
        case 0:
          return (k) => setToken(k, false);
        case 1:
          return (k) => setToken(k, true);
        case 2:
          return checkUsage;
        default:
          return checkAuth;
      }
    };

    for (let step = 0; step < 36; step += 1) {
      if (step % 3 === 0) {
        const k = keyFor(pick(3));
        const present = pick(2) === 1;
        await setToken(k, present);
        await checkUsage(k);
        await checkAuth(k);
      } else {
        const a = keyFor(pick(3));
        const b = otherKey(a, pick(2));
        await Promise.all([opFor(pick(4))(a), opFor(pick(4))(b)]);
      }
    }

    const allLines = readLog(fx.logPath);
    expect(allLines.length).toBeGreaterThan(0);
    for (const line of allLines) {
      expect(line).toContain('FORCE=1|');
    }
  }, 20_000);
});
