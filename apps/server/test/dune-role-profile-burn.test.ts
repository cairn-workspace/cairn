import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

describe('issue #8184: burn all remaining role-bypass exceptions via RoleProfile', () => {
  it('has zero role-bypass exceptions left in scripts/gates/dune-slot-ratchet.json', () => {
    const ratchet = JSON.parse(
      readFileSync(resolve(REPO_ROOT, 'scripts/gates/dune-slot-ratchet.json'), 'utf8'),
    ) as { exceptions: Array<{ rule: string; filePath: string }> };
    const roleBypassExceptions = ratchet.exceptions.filter((e) => e.rule === 'role-bypass');
    expect(roleBypassExceptions).toEqual([]);
  });

  it('passes dune-slot-gate across the repository with zero role-bypass violations', () => {
    const out = execFileSync(
      process.execPath,
      [resolve(REPO_ROOT, 'scripts/gates/dune-slot-gate.mjs')],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      },
    );
    expect(out).toContain('[dune-slot-gate] ok');
  });
});
