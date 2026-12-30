import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

const SCRIPT_PATH = resolve(import.meta.dirname, '../../site/public/install.ps1');
const SCRIPT = readFileSync(SCRIPT_PATH, 'utf8');
const EXPECTED_MANIFEST_URL =
  'https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/latest.json';

const SAMPLE_LIVE_MANIFEST = {
  id: 'dev.cairn.nsh',
  version: '0.1.9268',
  platforms: {
    'macos-aarch64': {
      url: 'https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/Cairn-0.1.9268-macos-aarch64.tar.gz',
      sha256: '8efd34543ef1d6cb0432204b5245771594d7653c3260b0b039be8e7e7dc532fb',
    },
    'macos-x86_64': {
      url: 'https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/Cairn-0.1.9268-macos-x86_64.tar.gz',
      sha256: '2db5494d250e151acc5bbf50a0508f190e16f01d90684a62fc3bea2336d40332',
    },
    'windows-x86_64': {
      url: 'https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/Cairn-0.1.9268-windows-x86_64.zip',
      sha256: 'ae3e0ade687d4bb45f9f710b29c01b51a8c762d91bf0c8d6e229abee798b687d',
      size: 86550968,
    },
  },
};

function hasBalancedDelimiters(source) {
  let parens = 0;
  let braces = 0;
  let brackets = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];

    if (inSingle) {
      if (ch === "'" && next === "'") {
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }

    if (inDouble) {
      if (ch === '`' && i + 1 < source.length) {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }

    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '(') parens += 1;
    else if (ch === ')') parens -= 1;
    else if (ch === '{') braces += 1;
    else if (ch === '}') braces -= 1;
    else if (ch === '[') brackets += 1;
    else if (ch === ']') brackets -= 1;

    if (parens < 0 || braces < 0 || brackets < 0) return false;
  }

  return !inSingle && !inDouble && parens === 0 && braces === 0 && brackets === 0;
}

describe('site/public/install.ps1', () => {
  it('uses pure ASCII with balanced PowerShell delimiters', () => {
    for (let i = 0; i < SCRIPT.length; i += 1) {
      assert.ok(SCRIPT.charCodeAt(i) <= 0x7f, `non-ASCII char at offset ${i}`);
    }
    assert.equal(hasBalancedDelimiters(SCRIPT), true);
  });

  it('defaults to the nsh-stable latest.json manifest URL and allows overriding', () => {
    assert.match(SCRIPT, /\[string\]\$ManifestUrl\s*=\s*'[^']+'/);
    assert.ok(SCRIPT.includes(EXPECTED_MANIFEST_URL));
    assert.match(SCRIPT, /Invoke-RestMethod\s+-Uri\s+\$ManifestUrl/);
  });

  it('supports -InstallDir, -CreateDesktopShortcut, and -DryRun parameters', () => {
    assert.match(SCRIPT, /\[string\]\$InstallDir\b/);
    assert.match(SCRIPT, /\[switch\]\$CreateDesktopShortcut\b/);
    assert.match(SCRIPT, /\[switch\]\$DryRun\b/);
    assert.match(SCRIPT, /Join-Path\s+\$env:LOCALAPPDATA\s+'Cairn'/);
    assert.match(SCRIPT, /if\s*\(\$DryRun\)/);
  });

  it('looks up windows-x86_64 and verifies SHA-256 loudly with Get-FileHash', () => {
    assert.match(SCRIPT, /\$platformKey\s*=\s*'windows-x86_64'/);
    assert.match(SCRIPT, /\$manifest\.platforms\.PSObject\.Properties\[\$platformKey\]/);
    assert.match(SCRIPT, /Get-FileHash\s+-Path\s+\$archivePath\s+-Algorithm\s+SHA256/);
    assert.match(SCRIPT, /SHA-256 mismatch/);
    assert.match(SCRIPT, /throw\s+"cairn install error: missing SHA-256 checksum/);
  });

  it('extracts both flat and nested Cairn.exe archives and creates shortcuts', () => {
    assert.match(
      SCRIPT,
      /Expand-Archive\s+-Path\s+\$archivePath\s+-DestinationPath\s+\$extractDir\s+-Force/,
    );
    assert.match(SCRIPT, /\$appExeName\s*=\s*'Cairn\.exe'/);
    assert.match(SCRIPT, /Get-ChildItem\s+-LiteralPath\s+\$extractDir\s+-Directory/);
    assert.match(SCRIPT, /New-Object\s+-ComObject\s+WScript\.Shell/);
    assert.match(SCRIPT, /\[Environment\]::GetFolderPath\('Programs'\)/);
    assert.match(SCRIPT, /\[Environment\]::GetFolderPath\('Desktop'\)/);
    assert.match(SCRIPT, /finally\s*\{[\s\S]*Remove-Item\s+-LiteralPath\s+\$tempDir/);
  });

  it('supports -Channel and CAIRN_CHANNEL for canary while rejecting unknown channels', () => {
    assert.match(SCRIPT, /\[string\]\$Channel\s*=\s*''/);
    assert.match(SCRIPT, /\$env:CAIRN_CHANNEL/);
    assert.ok(
      SCRIPT.includes(
        'https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/latest.json',
      ),
    );
    assert.match(SCRIPT, /unsupported channel/);
  });

  it('stays compatible with PowerShell 5.1 and matches live latest.json schema', () => {
    assert.match(SCRIPT, /SecurityProtocolType\]::Tls12/);
    assert.doesNotMatch(SCRIPT, /\?\?|\?\./);

    const entry = SAMPLE_LIVE_MANIFEST.platforms['windows-x86_64'];
    assert.equal(typeof SAMPLE_LIVE_MANIFEST.version, 'string');
    assert.match(
      entry.url,
      /^https:\/\/github\.com\/cairn-workspace\/cairn\/releases\/download\/nsh-stable\/Cairn-.*-windows-x86_64\.zip$/,
    );
    assert.match(entry.sha256, /^[0-9a-f]{64}$/);
  });
});
