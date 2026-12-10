import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const dir = join(import.meta.dirname, 'systemd');
const unit = (name) => readFileSync(join(dir, name), 'utf8');

test('the daily scorecard unit is free: it loads no provider key and runs no model', () => {
  const service = unit('cairn-self-use-scorecard.service');
  assert.doesNotMatch(service, /EnvironmentFile|self-use-acceptance|eval:self-use|run\.ts/);
  assert.match(service, /self-use-scorecard\.mjs/);
  assert.match(unit('cairn-self-use-scorecard.timer'), /OnCalendar=\*-\*-\* /);
});

test('the weekly unit runs the one-repetition weekly mode with a 6 USD week limit', () => {
  const service = unit('cairn-self-use-weekly.service');
  assert.match(service, /eval:self-use-weekly\s*$/m);
  assert.doesNotMatch(service, /signoff|flake-check/);
  assert.match(service, /^Environment=SELF_USE_WEEKLY_BUDGET_USD=6$/m);
  assert.match(service, /^EnvironmentFile=%h\/\.config\/cairn\/self-use-acceptance\.env$/m);
  assert.match(unit('cairn-self-use-weekly.timer'), /^OnCalendar=Sun /m);
});

test('both units run from the stable eval checkout and never touch the product units', () => {
  for (const name of ['cairn-self-use-scorecard.service', 'cairn-self-use-weekly.service']) {
    const text = unit(name);
    assert.match(text, /%h\/cairn-eval\/repo/);
    assert.doesNotMatch(text, /\.claude\/worktrees/);
    assert.doesNotMatch(text, /cairn-(server|daemon|self-deploy|trace-store)/);
  }
});
