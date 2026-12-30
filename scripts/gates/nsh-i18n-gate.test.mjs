import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  extractPlaceholders,
  scanNshHardcodedChinese,
  scanNshTextsReadAtLoad,
  textsReadAtLoad,
  validateNshI18nGate,
} from './nsh-i18n-gate.mjs';

test('scanNshHardcodedChinese flags hardcoded CJK outside i18n/ and ignores clean files', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-nsh-i18n-'));
  try {
    mkdirSync(join(root, 'apps/nsh/src/i18n'), { recursive: true });
    mkdirSync(join(root, 'apps/nsh/src/lib'), { recursive: true });
    writeFileSync(
      join(root, 'apps/nsh/src/i18n/zh-CN.ts'),
      'export const zhCN = { hello: "你好" };\n',
    );
    writeFileSync(
      join(root, 'apps/nsh/src/lib/clean.ts'),
      'import { t } from "../i18n";\nexport const msg = () => t("hello");\n',
    );
    writeFileSync(join(root, 'apps/nsh/src/lib/dirty.ts'), 'export const bad = "硬编码文案";\n');

    const hits = scanNshHardcodedChinese(root);
    assert.deepEqual(hits, ['apps/nsh/src/lib/dirty.ts']);

    const fail = validateNshI18nGate({ rootDir: root, baselineFiles: [] });
    assert.equal(fail.ok, false);
    assert.deepEqual(fail.newViolations, ['apps/nsh/src/lib/dirty.ts']);

    const pass = validateNshI18nGate({
      rootDir: root,
      baselineFiles: ['apps/nsh/src/lib/dirty.ts'],
    });
    assert.equal(pass.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('extractPlaceholders extracts sorted unique interpolation tokens', () => {
  assert.deepEqual(extractPlaceholders('处理「{title}」({count}) {title}'), ['count', 'title']);
  assert.deepEqual(extractPlaceholders('纯文本'), []);
});

test('repo nsh-i18n gate enforces zero hardcoded Chinese without a baseline file', () => {
  const res = validateNshI18nGate({ rootDir: process.cwd() });
  assert.equal(
    res.ok,
    true,
    `Unexpected new hardcoded Chinese files: ${res.newViolations.join(', ')}`,
  );
  assert.equal(
    res.detectedFiles.includes('apps/nsh/src/lib/start-suggestions.ts'),
    false,
    'start-suggestions.ts should be migrated to i18n',
  );
  assert.equal(
    res.detectedFiles.includes('apps/nsh/src/store/app-store/local-host.ts'),
    false,
    'local-host.ts should be migrated to i18n',
  );
});

test('a table of texts read while the module loads is caught, a getter is not', () => {
  const head = 'import { t } from "../i18n";\n';
  assert.deepEqual(textsReadAtLoad('a.ts', `${head}export const A = [{ label: t("x") }];`), [2]);
  assert.deepEqual(
    textsReadAtLoad('a.ts', `${head}export const A = [{ get label() { return t("x"); } }];`),
    [],
  );
  assert.deepEqual(textsReadAtLoad('a.ts', `${head}export const f = () => t("x");`), []);
});

test('no text of the app is fixed to the language it started in', () => {
  assert.deepEqual(scanNshTextsReadAtLoad(process.cwd()), []);
});
