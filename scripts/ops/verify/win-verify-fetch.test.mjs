import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

test('playwright-chromium composite action cleans broken packages.microsoft.com apt sources', () => {
  const actionPath = path.join(REPO_ROOT, '.github/actions/playwright-chromium/action.yml');
  const raw = fs.readFileSync(actionPath, 'utf8');
  assert.match(
    raw,
    /packages\\\.microsoft\\\.com|packages\.microsoft\.com/,
    'playwright-chromium action must sanitize broken packages.microsoft.com apt sources before apt-get update',
  );
  assert.match(
    raw,
    /\/etc\/apt\/sources\.list\.d/,
    'playwright-chromium action must inspect /etc/apt/sources.list.d/',
  );
});

test('no GitHub workflow bypasses ./.github/actions/playwright-chromium with raw playwright install --with-deps', () => {
  const wfDir = path.join(REPO_ROOT, '.github/workflows');
  const offenders = [];
  for (const name of fs.readdirSync(wfDir)) {
    if (!name.endsWith('.yml') && !name.endsWith('.yaml')) continue;
    const content = fs.readFileSync(path.join(wfDir, name), 'utf8');
    if (/playwright\s+install\b[^\n]*--with-deps/.test(content)) {
      offenders.push(name);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `Workflows must reuse ./.github/actions/playwright-chromium instead of raw playwright install --with-deps: ${offenders.join(', ')}`,
  );
  const macWf = fs.readFileSync(path.join(wfDir, 'tauri-mac-build.yml'), 'utf8');
  assert.match(
    macWf,
    /uses:\s*\.\/\.github\/actions\/playwright-chromium/,
    'tauri-mac-build.yml onboarding-soak-gate must use ./.github/actions/playwright-chromium',
  );
});

test('tauri-win-build.yml includes windows-verify MSI smoke job with screenshots and release-note link', () => {
  const winWf = fs.readFileSync(
    path.join(REPO_ROOT, '.github/workflows/tauri-win-build.yml'),
    'utf8',
  );
  assert.match(winWf, /^\s{2}windows-verify:/m, 'windows-verify job must exist');
  assert.match(
    winWf,
    /msiexec\.exe|msiexec\s+\/i/i,
    'windows-verify must install the MSI via msiexec',
  );
  assert.match(winWf, /INSTALLDIR=/i, 'windows-verify must install MSI into a custom INSTALLDIR');
  assert.match(
    winWf,
    /\/api\/server\/version/,
    'windows-verify must probe the running app health endpoint',
  );
  assert.match(
    winWf,
    /cairn-tauri-windows-verify-x64/,
    'windows-verify must upload cairn-tauri-windows-verify-x64 artifact',
  );
  assert.match(
    winWf,
    /needs:\s*\[decide,\s*build-windows,\s*windows-verify\]/,
    'publish-release must wait for windows-verify',
  );
});

test('win-verify-fetch builds a light-theme plain-Chinese review HTML with embedded screenshots', async () => {
  const mod = await import('./win-verify-fetch.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's288-win-verify-'));
  try {
    const artifactDir = path.join(tmpDir, 'artifact');
    const outDir = path.join(tmpDir, 'review');
    fs.mkdirSync(artifactDir, { recursive: true });
    fs.writeFileSync(
      path.join(artifactDir, 'summary.json'),
      JSON.stringify({
        ok: true,
        version: '0.1.9999',
        sha: 'abcdef1234567890',
        msiName: 'Cairn_0.1.9999_x64_en-US.msi',
        installDir: 'C:\\cairn-win-verify\\app',
        nodeVersion: 'v24.22.3',
        healthStatus: 200,
        serverOrigin: 'http://127.0.0.1:54321',
        capturedAt: '2026-12-15T14:20:00Z',
        screenshots: ['01-windows-desktop-cairn.png', '02-windows-app-ui.png'],
      }),
    );
    fs.writeFileSync(
      path.join(artifactDir, '01-windows-desktop-cairn.png'),
      Buffer.from([137, 80, 78, 71]),
    );
    fs.writeFileSync(
      path.join(artifactDir, '02-windows-app-ui.png'),
      Buffer.from([137, 80, 78, 71]),
    );

    const result = mod.buildReviewBundle({
      artifactDir,
      outDir,
      runId: '123456789',
      runUrl: 'https://github.com/xiechimon/cairn/actions/runs/123456789',
    });

    assert.equal(result.screenshots.length, 2);
    const html = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
    assert.match(html, /#faf9f6/i, 'review page must use unified light theme #faf9f6');
    assert.match(html, /<details>/, 'raw evidence must be folded inside <details>');
    assert.match(html, /01-windows-desktop-cairn\.png/);
    assert.match(html, /02-windows-app-ui\.png/);
    assert.ok(fs.existsSync(path.join(outDir, '01-windows-desktop-cairn.png')));
    assert.ok(fs.existsSync(path.join(outDir, '02-windows-app-ui.png')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('desktop build workflows preserve per-target updater endpoints with latest.json fallback', () => {
  for (const wfName of ['tauri-mac-build.yml', 'tauri-win-build.yml']) {
    const raw = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows', wfName), 'utf8');
    assert.match(
      raw,
      /latest-\{\{target\}\}-\{\{arch\}\}\.json/,
      `${wfName} must stamp per-target latest-{{target}}-{{arch}}.json updater endpoint`,
    );
    assert.match(
      raw,
      /desktop-\$\{process\.env\.BUILD_CHANNEL\}\/latest\.json/,
      `${wfName} must retain latest.json fallback updater endpoint`,
    );
  }
});

function listSourceFiles(rootDir) {
  const results = [];
  if (!fs.existsSync(rootDir)) return results;
  for (const top of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!top.isDirectory()) continue;
    const srcDir = path.join(rootDir, top.name, 'src');
    if (!fs.existsSync(srcDir)) continue;
    const stack = [srcDir];
    while (stack.length > 0) {
      const current = stack.pop();
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (/\.(ts|tsx|mts|js|mjs)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
          results.push(full);
        }
      }
    }
  }
  return results;
}

test('all apps/*/src and packages/*/src route fchmod through @cairn/shared/posix-fs', () => {
  const allowed = path.join(REPO_ROOT, 'packages/shared/src/node/posix-fs.ts');
  assert.ok(fs.existsSync(allowed), 'packages/shared/src/node/posix-fs.ts must exist');
  const posixFsRaw = fs.readFileSync(allowed, 'utf8');
  assert.match(
    posixFsRaw,
    /process\.platform\s*!==\s*['"]win32['"]/,
    'posix-fs.ts must guard fchmodSync against win32',
  );

  const files = [
    ...listSourceFiles(path.join(REPO_ROOT, 'apps')),
    ...listSourceFiles(path.join(REPO_ROOT, 'packages')),
  ];
  assert.ok(files.length > 50, 'expected to scan runtime source files across apps/ and packages/');

  const offenders = [];
  for (const file of files) {
    if (file === allowed) continue;
    const raw = fs.readFileSync(file, 'utf8');
    if (/\bfchmod(?:Sync)?\s*\(/.test(raw)) {
      offenders.push(path.relative(REPO_ROOT, file));
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `raw fchmod/fchmodSync calls outside packages/shared/src/node/posix-fs.ts crash Windows with EPERM: ${offenders.join(', ')}`,
  );
});
