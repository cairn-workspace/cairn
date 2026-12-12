import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const SERVICE_UNIT_PATH = fileURLToPath(
  new URL('../../scripts/ops/systemd/cairn-self-use-weekly.service', import.meta.url),
);

describe('s136 computer.ts SSH config resolution & weekly systemd sandbox bindings', () => {
  const originalHome = process.env.HOME;
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    vi.resetModules();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('resolves -F config, -i id_ed25519, and known_hosts after HOME is switched to throwaway ownerHome', async () => {
    const serviceHome = makeTempDir('cairn-s136-service-home-');
    const sshDir = join(serviceHome, '.ssh');
    mkdirSync(sshDir, { recursive: true });

    const configPath = join(sshDir, 'config');
    const keyPath = join(sshDir, 'id_ed25519');
    const knownHostsPath = join(sshDir, 'known_hosts');
    writeFileSync(configPath, 'Host macmini\n  HostName 100.83.149.60\n  User ian\n', 'utf8');
    writeFileSync(keyPath, 'FAKE-PRIVATE-KEY\n', { encoding: 'utf8', mode: 0o600 });
    writeFileSync(knownHostsPath, '100.83.149.60 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA\n', 'utf8');

    process.env.HOME = serviceHome;
    vi.resetModules();
    const { sshBaseArgs } = await import('../self-use/computer.js');

    const throwawayOwnerHome = makeTempDir('cairn-s136-owner-home-');
    process.env.HOME = throwawayOwnerHome;

    const args = sshBaseArgs('/tmp/srt-proxy.mjs');

    expect(args).toContain('-F');
    expect(args[args.indexOf('-F') + 1]).toBe(configPath);
    expect(args).toContain('-i');
    expect(args[args.indexOf('-i') + 1]).toBe(keyPath);
    expect(args).toContain(`UserKnownHostsFile=${knownHostsPath} /dev/null`);
    expect(args).toContain(`ProxyCommand=${process.execPath} /tmp/srt-proxy.mjs %h %p`);
  });

  it('skips an empty throwaway ownerHome/.ssh directory in favor of INITIAL_SSH_DIR with config', async () => {
    const serviceHome = makeTempDir('cairn-s136-service-home-');
    const serviceSshDir = join(serviceHome, '.ssh');
    mkdirSync(serviceSshDir, { recursive: true });
    const configPath = join(serviceSshDir, 'config');
    writeFileSync(configPath, 'Host macmini\n  HostName 100.83.149.60\n', 'utf8');

    process.env.HOME = serviceHome;
    vi.resetModules();
    const { sshBaseArgs } = await import('../self-use/computer.js');

    const throwawayOwnerHome = makeTempDir('cairn-s136-owner-home-');
    mkdirSync(join(throwawayOwnerHome, '.ssh'), { recursive: true });
    process.env.HOME = throwawayOwnerHome;

    const args = sshBaseArgs(null);

    expect(args).toContain('-F');
    expect(args[args.indexOf('-F') + 1]).toBe(configPath);
    expect(args).toContain('UserKnownHostsFile=/dev/null');
  });

  it('supports explicit sshDir without config or known_hosts on read-only mounts', async () => {
    const bareSshDir = makeTempDir('cairn-s136-bare-ssh-');
    const { sshBaseArgs } = await import('../self-use/computer.js');

    const args = sshBaseArgs(null, bareSshDir);

    expect(args).not.toContain('-F');
    expect(args).not.toContain('-i');
    expect(args).toContain('UserKnownHostsFile=/dev/null');
  });

  it('binds -%h/.ssh for getpwuid()->pw_dir and sets loopback NO_PROXY in cairn-self-use-weekly.service', () => {
    const unitText = readFileSync(SERVICE_UNIT_PATH, 'utf8');
    const lines = unitText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'));

    const bindReadOnlyTokens = lines
      .filter((line) => line.startsWith('BindReadOnlyPaths='))
      .flatMap((line) => line.slice('BindReadOnlyPaths='.length).trim().split(/\s+/));

    expect(bindReadOnlyTokens).toContain('-%h/.ssh');
    expect(bindReadOnlyTokens).toContain('-%h/.ssh:%h/cairn-eval/work/home/.ssh');

    const envLines = lines.filter((line) => line.startsWith('Environment='));
    expect(envLines).toContain('Environment=NO_PROXY=127.0.0.1,localhost,::1');
    expect(envLines).toContain('Environment=no_proxy=127.0.0.1,localhost,::1');

    const execStartLine = lines.find((line) => line.startsWith('ExecStart='));
    expect(execStartLine).toBeDefined();
    expect(execStartLine).toContain('NO_PROXY=127.0.0.1,localhost,::1');
    expect(execStartLine).toContain('no_proxy=127.0.0.1,localhost,::1');
  });
});
