import { expect, test } from 'vitest';
import { realDoctorEnv } from '../src/inventory/doctor.js';

test('realDoctorEnv resolves commands with where.exe on win32 instead of sh', () => {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const docEnv = realDoctorEnv({
    platform: 'win32',
    run: (cmd, args) => {
      calls.push({ cmd, args });
      return { status: args[0] === 'codebuddy' ? 0 : 1, stdout: '' };
    },
  });

  expect(docEnv.which('codebuddy')).toBe(true);
  expect(docEnv.which('missing-cli')).toBe(false);
  expect(calls).toEqual([
    { cmd: 'where.exe', args: ['codebuddy'] },
    { cmd: 'where.exe', args: ['missing-cli'] },
  ]);
});
