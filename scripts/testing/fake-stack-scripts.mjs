import { cpSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

export function installStackScripts(repo, root) {
  const link = (from, to, except) => {
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(from))
      if (name !== except) symlinkSync(join(from, name), join(to, name));
  };
  link(join(repo, 'scripts'), join(root, 'scripts'), 'testing');
  link(join(repo, 'scripts/testing'), join(root, 'scripts/testing'), 'verify-cairn');
  cpSync(join(repo, 'scripts/testing/verify-cairn'), join(root, 'scripts/testing/verify-cairn'), {
    recursive: true,
  });
}
