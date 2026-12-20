import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { InstallationSnapshot } from '@botiverse/oar';
import { OAR_MANAGED_HARNESSES } from '@cairn/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  installManagedRuntime,
  type ManagedRuntimeLike,
  probeAllManagedRuntimes,
  probeManagedRuntime,
} from '../src/index.js';

const FAKE_NPM = `#!/bin/sh
[ "$1" = "install" ] || exit 1
prefix=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--prefix" ]; then prefix="$2"; shift; fi
  shift
done
[ -n "$prefix" ] || exit 2
echo install >> "$HOME/npm-calls"
sleep 0.3
mkdir -p "$prefix/bin"
cat > "$prefix/bin/doubao" <<'EOF'
#!/bin/sh
if [ "$1" = "--version" ]; then echo "doubao 2.41.1"; exit 0; fi
if [ "$1" = "auth" ]; then echo "login_required: 当前未登录"; exit 4; fi
exit 0
EOF
chmod +x "$prefix/bin/doubao"
`;

const restores: Array<() => void> = [];
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
});

function setEnv(key: 'HOME' | 'PATH', value: string): void {
  const before = process.env[key];
  process.env[key] = value;
  restores.push(() => {
    if (before === undefined) delete process.env[key];
    else process.env[key] = before;
  });
}

function scratchHome(): { home: string; env: NodeJS.ProcessEnv } {
  const home = mkdtempSync(join(tmpdir(), 'doubao-managed-'));
  restores.push(() => rmSync(home, { recursive: true, force: true }));
  const fakeBin = join(home, 'fake-bin');
  mkdirSync(fakeBin);
  writeFileSync(join(fakeBin, 'npm'), FAKE_NPM);
  chmodSync(join(fakeBin, 'npm'), 0o755);
  const path = [fakeBin, '/usr/bin', '/bin'].join(delimiter);
  setEnv('HOME', home);
  setEnv('PATH', path);
  return { home, env: { HOME: home, PATH: path } };
}

const available: InstallationSnapshot = {
  kind: 'available',
  via: 'executable',
  command: 'stub',
  version: '1.0.0',
};

function otherRuntimesInstalled(): Record<string, ManagedRuntimeLike> {
  return Object.fromEntries(
    OAR_MANAGED_HARNESSES.map((harness) => [
      harness.id,
      { id: harness.id, installation: async () => available },
    ]),
  );
}

describe.skipIf(process.platform === 'win32')('Doubao is a runtime Cairn installs itself', () => {
  it('lists Doubao in the runner runtime inventory as installable', async () => {
    const { env } = scratchHome();
    const entries = await probeAllManagedRuntimes({
      env,
      runtimes: otherRuntimesInstalled(),
      now: () => 7,
    });
    expect(entries.find((entry) => (entry.runtime as string) === 'doubao')).toMatchObject({
      installState: 'not_found',
      installable: true,
    });
  });

  it('installs Doubao into the managed location and runs it from there', async () => {
    const { env } = scratchHome();
    const outcome = await installManagedRuntime('doubao' as never, { env, now: () => 7 });
    expect(outcome).toMatchObject({ ok: true, action: 'installed' });
    expect(outcome.after).toMatchObject({
      installState: 'available',
      version: '2.41.1',
      authState: 'logged_out',
    });
  });

  it('runs one install when a second request arrives while the first is still installing', async () => {
    const { home, env } = scratchHome();
    const [first, second] = await Promise.all([
      installManagedRuntime('doubao' as never, { env, now: () => 7 }),
      installManagedRuntime('doubao' as never, { env, now: () => 7 }),
    ]);
    expect(first.after.installState).toBe('available');
    expect(second.after.installState).toBe('available');
    expect(readFileSync(join(home, 'npm-calls'), 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it('does not run a Doubao that is only on PATH', async () => {
    const { home, env } = scratchHome();
    const userBin = join(home, 'user-bin');
    mkdirSync(userBin);
    writeFileSync(join(userBin, 'doubao'), '#!/bin/sh\necho "doubao 9.9.9"\n');
    chmodSync(join(userBin, 'doubao'), 0o755);
    const path = [userBin, env.PATH].join(delimiter);
    setEnv('PATH', path);
    const entry = await probeManagedRuntime('doubao' as never, {
      env: { ...env, PATH: path },
      now: () => 7,
    });
    expect(entry.installState).toBe('not_found');
  });
});
