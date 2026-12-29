import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ALLOWLISTED_IDENTIFIER_FILES,
  findAsciiTextMatchingViolations,
  isScannedSourceFile,
} from './unicode-text-matching-gate.mjs';

describe('unicode-text-matching-gate', () => {
  it('scans only non-test source files under packages, apps/server/src, and apps/daemon/src', () => {
    assert.equal(isScannedSourceFile('packages/oar-runtime/src/mcp/mcp-tool-economy.ts'), true);
    assert.equal(isScannedSourceFile('apps/server/src/services/memory/memory-recall.ts'), true);
    assert.equal(isScannedSourceFile('apps/daemon/src/index.mjs'), true);
    assert.equal(
      isScannedSourceFile('packages/oar-runtime/test/mcp-tool-economy-unicode.test.ts'),
      false,
    );
    assert.equal(isScannedSourceFile('apps/server/src/services/memory-recall.test.ts'), false);
    assert.equal(isScannedSourceFile('scripts/gates/unicode-text-matching-gate.mjs'), false);
    assert.equal(isScannedSourceFile('apps/web/src/App.tsx'), false);
  });

  it('flags ASCII-only splitting and tokenizing regexes in non-allowlisted files', () => {
    const sample = [
      'const a = text.split(/[^a-zA-Z0-9]+/);',
      'const b = text.split(/[^A-Za-z0-9]+/g);',
      'const c = text.replace(/[^a-z0-9]+/g, "");',
      'const d = text.replace(/[^a-z0-9]/g, "");',
      'const e = text.match(/[a-zA-Z0-9]+/g);',
      'const f = text.matchAll(/[a-z0-9]+/g);',
      'const g = /[a-z0-9]/.test(ch);',
    ].join('\n');

    const violations = findAsciiTextMatchingViolations(
      'packages/oar-runtime/src/mcp/mcp-tool-economy.ts',
      sample,
    );

    assert.equal(violations.length, 7);
    assert.deepEqual(
      violations.map((v) => v.line),
      [1, 2, 3, 4, 5, 6, 7],
    );
  });

  it('allows Unicode-aware regexes and ignores comment lines', () => {
    const sample = [
      '// old pattern was /[^a-zA-Z0-9]+/',
      'const key = name.normalize("NFKC").toLowerCase().replace(/[^\\p{L}\\p{N}]/gu, "");',
      'const re = /[\\p{L}\\p{N}]/u;',
    ].join('\n');

    const violations = findAsciiTextMatchingViolations(
      'packages/shared/src/tools/connector-directory.ts',
      sample,
    );

    assert.deepEqual(violations, []);
  });

  it('skips explicitly allowlisted identifier files', () => {
    const sample = 'const slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, "-");';
    const violations = findAsciiTextMatchingViolations(
      'packages/shared/src/tools/repo-ref.ts',
      sample,
    );
    assert.deepEqual(violations, []);
  });

  it('does not allowlist the four fixed text-matching sites', () => {
    assert.equal(
      ALLOWLISTED_IDENTIFIER_FILES.has('packages/oar-runtime/src/mcp/mcp-tool-economy.ts'),
      false,
    );
    assert.equal(
      ALLOWLISTED_IDENTIFIER_FILES.has('apps/server/src/services/memory/memory-recall.ts'),
      false,
    );
    assert.equal(
      ALLOWLISTED_IDENTIFIER_FILES.has('apps/server/src/services/memory/cjk-fts5.ts'),
      false,
    );
    assert.equal(
      ALLOWLISTED_IDENTIFIER_FILES.has('packages/shared/src/tools/connector-directory.ts'),
      false,
    );
  });
});
