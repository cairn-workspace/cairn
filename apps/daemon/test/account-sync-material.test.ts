import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  AccountSyncError,
  exportOpencodeAuth,
  importOpencodeAuth,
  writeSecretInsideAccount,
} from '../src/runtime/oar/account-sync-material.js';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-account-sync-material-'));
  temps.push(dir);
  return dir;
}

function opencodeCli(root: string): string {
  const cli = join(root, 'opencode');
  writeFileSync(
    cli,
    [
      '#!/bin/sh',
      'f="$XDG_DATA_HOME/opencode/fake-auth.json"',
      'if [ "$1 $2" = "auth export" ]; then if [ -f "$f" ]; then cat "$f"; else echo "[]"; fi; exit 0; fi',
      'if [ "$1 $2" = "auth import" ]; then mkdir -p "$(dirname "$f")"; cat > "$f"; exit 0; fi',
      'exit 1',
      '',
    ].join('\n'),
  );
  chmodSync(cli, 0o755);
  return cli;
}

const OPENCODE_AUTH = '[{"provider":"opencode-go","key":"dummy-opencode-key"}]';

describe('account sync material', () => {
  test('secrets are written only inside the account folder', () => {
    const root = tempDir();
    const account = join(root, 'acct');
    const outside = join(root, 'outside');
    mkdirSync(account);
    mkdirSync(outside);

    expect(() => writeSecretInsideAccount(account, join(account, '..', 'escape'), 'x')).toThrow(
      AccountSyncError,
    );
    expect(() => writeSecretInsideAccount(account, join(outside, 'escape'), 'x')).toThrow(
      AccountSyncError,
    );
    symlinkSync(outside, join(account, 'linked'));
    expect(() => writeSecretInsideAccount(account, join(account, 'linked', 'escape'), 'x')).toThrow(
      AccountSyncError,
    );
    symlinkSync(join(outside, 'target'), join(account, 'file-link'));
    expect(() => writeSecretInsideAccount(account, join(account, 'file-link'), 'x')).toThrow(
      AccountSyncError,
    );
    expect(existsSync(join(outside, 'escape'))).toBe(false);
    expect(existsSync(join(outside, 'target'))).toBe(false);

    writeSecretInsideAccount(account, join(account, 'data', 'secret'), 'ok');
    expect(readFileSync(join(account, 'data', 'secret'), 'utf8')).toBe('ok');
  });

  test.runIf(process.platform === 'linux')(
    'a link to a folder whose name differs only in case is still outside',
    () => {
      const root = tempDir();
      const account = join(root, 'acct');
      const lookalike = join(root, 'ACCT');
      mkdirSync(account);
      mkdirSync(lookalike);
      symlinkSync(lookalike, join(account, 'linked'));

      expect(() =>
        writeSecretInsideAccount(account, join(account, 'linked', 'escape'), 'x'),
      ).toThrow(AccountSyncError);
      expect(existsSync(join(lookalike, 'escape'))).toBe(false);
    },
  );

  test.runIf(process.platform !== 'win32')(
    'an OpenCode login goes out through its own export and lands through its own import',
    async () => {
      const root = tempDir();
      const cli = opencodeCli(root);
      const source = { PATH: process.env.PATH ?? '', XDG_DATA_HOME: join(root, 'source') };
      const target = { PATH: process.env.PATH ?? '', XDG_DATA_HOME: join(root, 'target') };

      await expect(exportOpencodeAuth(cli, source)).rejects.toMatchObject({
        failure: 'source-signed-out',
      });
      mkdirSync(join(root, 'source', 'opencode'), { recursive: true });
      writeFileSync(join(root, 'source', 'opencode', 'fake-auth.json'), OPENCODE_AUTH);

      const exported = await exportOpencodeAuth(cli, source);
      await importOpencodeAuth(cli, target, exported);
      expect(readFileSync(join(root, 'target', 'opencode', 'fake-auth.json'), 'utf8')).toBe(
        readFileSync(join(root, 'source', 'opencode', 'fake-auth.json'), 'utf8'),
      );

      for (const broken of ['not json', '[]', '{}']) {
        await expect(importOpencodeAuth(cli, target, broken)).rejects.toMatchObject({
          failure: 'check-failed',
        });
      }
    },
  );
});
