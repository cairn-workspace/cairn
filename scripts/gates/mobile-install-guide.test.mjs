import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const GUIDE_REL_SEGMENTS = ['site', 'public', 'docs', 'install-mobile.md'];
const GUIDE_PATH = join(ROOT, ...GUIDE_REL_SEGMENTS);
const GUIDE_URL = new URL(['docs', 'install-mobile.md'].join('/'), 'https://cairne.org/').href;
const LLMS_PATH = join(ROOT, 'site', 'public', 'llms.txt');

test('agent-readable mobile install guide exists and covers macOS, Windows, SideStore, iloader, LocalDevVPN, Developer Mode, VPN conflict, and shortcuts', () => {
  assert.equal(existsSync(GUIDE_PATH), true, `expected ${GUIDE_REL_SEGMENTS.join('/')} to exist`);
  const guide = readFileSync(GUIDE_PATH, 'utf8');
  const requiredSnippets = [
    'SideStore',
    'iloader',
    'LocalDevVPN',
    'Developer Mode',
    'macOS',
    'Windows',
    '3-app',
    '7 days',
    'Tailscale',
    'Shadowrocket',
    'VPN On Demand',
    'Refresh All Apps',
    'https://github.com/NRG-Wardog/sidestore-auto-refresh',
    'https://routinehub.co/user/dlshad',
    GUIDE_URL,
  ];
  for (const snippet of requiredSnippets) {
    assert.ok(
      guide.includes(snippet),
      `expected ${GUIDE_REL_SEGMENTS.join('/')} to include "${snippet}"`,
    );
  }
});

test('site/public/llms.txt links directly to the published mobile install guide URL', () => {
  const llms = readFileSync(LLMS_PATH, 'utf8');
  assert.ok(llms.includes(GUIDE_URL), `expected site/public/llms.txt to link to ${GUIDE_URL}`);
  assert.equal(
    llms.includes('Planned mobile install guide'),
    false,
    'expected site/public/llms.txt to replace the planned placeholder with the published guide URL',
  );
});
