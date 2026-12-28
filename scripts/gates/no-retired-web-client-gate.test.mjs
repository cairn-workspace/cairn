import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  runNoRetiredWebClientGate,
  scanTextForRetiredWebClient,
} from './no-retired-web-client-gate.mjs';

test('flags retired Cairn web client copy across site, docs, and i18n', () => {
  const cases = [
    ['site/src/content/docs/guides/demo.mdx', 'Open the Cairn web app over Tailscale Serve.'],
    ['site/src/content/docs/guides/demo.mdx', 'Mobile web app over Tailscale Serve + Slack'],
    ['site/src/content/docs/guides/demo.mdx', 'Desktop app (macOS, Windows) & web app'],
    [
      'site/src/content/docs/guides/demo.mdx',
      'Open `https://<machine>.<tailnet>.ts.net/app` on your phone.',
    ],
    ['site/src/content/docs/guides/demo.mdx', 'Want native apps instead of a Tailscale PWA.'],
    [
      'site/src/content/docs/docs/search-and-usage.mdx',
      'In a browser, open `/app/usage` on your Cairn address.',
    ],
    ['docs/deploy/tailscale-mobile.md', 'Open `http://127.0.0.1:8787/app` on that computer.'],
    [
      'apps/nsh/src/i18n/en-US/providers.ts',
      '"skills.removeDesc": "Restore it from the web archive."',
    ],
    ['apps/nsh/src/i18n/zh-CN/providers.ts', '"skills.removeDesc": "可以在网页端的归档里恢复。"'],
    [
      'site/src/content/docs/zh-cn/guides/shouji-tailscale-yuancheng-shenpi.mdx',
      '在 Cairn 设置 -> 远程访问生成一次性配对码，在手机浏览器打开 HTTPS 地址完成配对。',
    ],
    [
      'docs/deploy/tailscale-mobile.md',
      'Alternatively, open Cairn **at that HTTPS address**, choose Add Runner, and copy its commands.',
    ],
    [
      'docs/deploy/self-hosted-vps.md',
      'Open `https://<your-domain>/app` in your browser and sign in.',
    ],
  ];

  for (const [file, line] of cases) {
    const violations = scanTextForRetiredWebClient(file, line);
    assert.ok(violations.length > 0, `expected violation for ${file}: ${line}`);
  }
});

test('allows web app when referring to something a task built or retired history', () => {
  const allowed = [
    ['apps/nsh/src/i18n/en-US/sidebar-panel.ts', '"taskApp.kind": "Web app",'],
    [
      'site/src/content/docs/guides/demo.mdx',
      'Preview the web app a task built inside the native client.',
    ],
    [
      'site/src/content/docs/guides/demo.mdx',
      'The legacy web client was retired in December 2026.',
    ],
    [
      'docs/deploy/tailscale-mobile.md',
      'Install the native Cairn iOS app via SideStore over Tailscale Serve.',
    ],
    [
      'site/src/content/docs/docs/runner.mdx',
      'Launch agent `~/Library/LaunchAgents/app.cairn.runner.plist`.',
    ],
  ];

  for (const [file, line] of allowed) {
    const violations = scanTextForRetiredWebClient(file, line);
    assert.deepEqual(violations, [], `unexpected violation for ${file}: ${line}`);
  }
});

test('runNoRetiredWebClientGate scans temp repo tree and ignores architecture history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-no-web-client-'));
  try {
    mkdirSync(join(dir, 'apps/nsh/src/i18n/en-US'), { recursive: true });
    mkdirSync(join(dir, 'site/src/content/docs/docs/architecture'), { recursive: true });
    mkdirSync(join(dir, 'site/src/content/docs/guides'), { recursive: true });
    writeFileSync(
      join(dir, 'apps/nsh/src/i18n/en-US/sidebar-panel.ts'),
      'export default { "taskApp.kind": "Web app" };\n',
    );
    writeFileSync(
      join(dir, 'site/src/content/docs/docs/architecture/09-clients.md'),
      '## Web Client (retired)\nThe web UI was removed.\n',
    );
    writeFileSync(
      join(dir, 'site/src/content/docs/guides/ok.mdx'),
      'Install the native Cairn desktop and iOS apps.\n',
    );
    const clean = runNoRetiredWebClientGate(dir);
    assert.equal(clean.ok, true);
    assert.equal(clean.violations.length, 0);

    writeFileSync(
      join(dir, 'site/src/content/docs/guides/bad.mdx'),
      'Open the Cairn web app at `https://host.ts.net/app`.\n',
    );
    const dirty = runNoRetiredWebClientGate(dir);
    assert.equal(dirty.ok, false);
    assert.ok(dirty.violations.length >= 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
