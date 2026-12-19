import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runSync } from './sync-connector-catalog.mjs';

test('sync-connector-catalog offline deterministic mode deduplicates and normalizes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-catalog-sync-'));
  try {
    const remoteFixture = path.join(tmpDir, 'remote-mcp.ts');
    const composioFixture = path.join(tmpDir, 'toolkits.json');
    const outRemote = path.join(tmpDir, 'out-remote.json');
    const outReadme = path.join(tmpDir, 'README.md');
    const outComposio = path.join(tmpDir, 'out-composio.json');

    fs.writeFileSync(
      remoteFixture,
      `
const OAUTH = [
  ["linear", "Linear", "https://mcp.linear.app/mcp", "linear.app", "project management", "Issues in Linear"],
  ["linear-dup", "Linear!", "https://mcp.linear.app/v2", "linear.app", "developer", "Duplicate key"],
  ["stripe", "Stripe", "https://mcp.stripe.com", "stripe.com", "payments", "Payments in Stripe"],
];
const OPEN = [
  ["exa", "Exa", "https://mcp.exa.ai/mcp", "exa.ai", "search", "Web search"],
];
`,
      'utf8',
    );

    fs.writeFileSync(
      composioFixture,
      JSON.stringify([
        {
          slug: 'gmail',
          name: 'Gmail',
          description: 'Email service',
          category: 'email',
          logo: 'https://logos.composio.dev/api/gmail',
          authSchemes: ['OAUTH2'],
          composioManagedAuthSchemes: ['OAUTH2'],
          toolCount: 63,
          triggerCount: 2,
          tools: [{ slug: 'GMAIL_SEND' }],
        },
        {
          slug: 'GMAIL',
          name: 'Gmail Duplicate',
          description: 'Duplicate slug',
          category: 'email',
          toolCount: 1,
        },
        {
          slug: 'github',
          name: 'GitHub',
          description: 'Code hosting',
          category: 'developer tools',
          tools: [{ slug: 'GITHUB_GET_REPO' }, { slug: 'GITHUB_CREATE_ISSUE' }],
        },
      ]),
      'utf8',
    );

    const summary = await runSync([
      '--from-remote',
      remoteFixture,
      '--from-composio',
      composioFixture,
      '--out-remote',
      outRemote,
      '--out-readme',
      outReadme,
      '--out-composio',
      outComposio,
    ]);

    assert.equal(summary.remoteCount, 3);
    assert.equal(summary.composioCount, 2);
    assert.match(summary.composioSha256, /^[0-9a-f]{64}$/);

    const remoteOut = JSON.parse(fs.readFileSync(outRemote, 'utf8'));
    assert.equal(remoteOut.length, 3);
    assert.deepEqual(remoteOut[0].categories, ['productivity']);
    assert.equal(remoteOut[0].auth, 'oauth');
    assert.equal(remoteOut[1].categories[0], 'finance');
    assert.equal(remoteOut[2].auth, 'none');
    assert.equal(remoteOut[2].website, 'https://exa.ai');

    const composioOut = JSON.parse(fs.readFileSync(outComposio, 'utf8'));
    assert.equal(composioOut.count, 2);
    assert.equal(composioOut.toolkits[0].slug, 'gmail');
    assert.equal(composioOut.toolkits[0].tools, 63);
    assert.equal(composioOut.toolkits[0].triggers, 2);
    assert.deepEqual(composioOut.toolkits[0].auth, ['OAUTH2']);
    assert.equal(composioOut.toolkits[1].slug, 'github');
    assert.equal(composioOut.toolkits[1].tools, 2);
    assert.equal(composioOut.toolkits[1].triggers, undefined);

    const readme = fs.readFileSync(outReadme, 'utf8');
    assert.match(readme, /Entries: 3/);
    assert.match(readme, /Entries: 2/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
