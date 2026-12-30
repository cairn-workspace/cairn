import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  extractPlaceholders,
  renderedCopyLength,
  scanNshCopyConciseness,
  scanNshForbiddenTerms,
  scanNshHardcodedChinese,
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

test('scanNshForbiddenTerms flags translated Coordinator terms and accepts preserved English terms', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-nsh-i18n-terms-'));
  try {
    mkdirSync(join(root, 'apps/nsh/src/i18n/zh-CN'), { recursive: true });
    writeFileSync(
      join(root, 'apps/nsh/src/i18n/zh-CN/sample.ts'),
      'export const zhSample = {\n  "ok": "发给 Coordinator…",\n  "bad1": "发给总管…",\n  "bad2": "由协调者运行",\n};\n',
    );
    const hits = scanNshForbiddenTerms(root);
    assert.deepEqual(
      hits.map((h) => [h.key, h.term]),
      [
        ['bad1', '总管'],
        ['bad2', '协调者'],
      ],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('scanNshCopyConciseness enforces length ratchet while exempting keywords, scenes, and prompt templates', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-nsh-i18n-concise-'));
  try {
    mkdirSync(join(root, 'apps/nsh/src/i18n/zh-CN'), { recursive: true });
    writeFileSync(
      join(root, 'apps/nsh/src/i18n/zh-CN/sample.ts'),
      [
        'export const zhSample = {',
        '  "settings.keywords.long": "这是一段很长的搜索关键词列表，用于模糊匹配设置页面里的各种条目和同义词，不受文案长度上限约束。",',
        '  "scene.demo": "这是一段用于引导演示场景的长文本，描述示例对话上下文，不受 UI 小字上限约束。",',
        '  "automationTemplates.demo.prompt": "检查主分支最近一次 CI，如果是红的找出第一个让它变红的提交并给出修复建议。",',
        '  "ui.concise": "添加 {added} · 重复 {duplicate} · 无效 {invalid}",',
        '  "ui.bloated": "这是一段超过四十个字符的冗长小字说明文案，用来测试精简闸门是否能准确拦截多句废话和不必要的背景解释。",',
        '};',
        '',
      ].join('\n'),
    );
    assert.equal(renderedCopyLength('添加 {added} · 重复 {duplicate} · 无效 {invalid}'), 21);
    const res = scanNshCopyConciseness(root);
    assert.equal(res.ok, false);
    assert.deepEqual(
      res.overLimit.map((v) => v.key),
      ['ui.bloated'],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('repo nsh-i18n gate enforces zero hardcoded Chinese, zero forbidden terms, and concise zh-CN copy', () => {
  const res = validateNshI18nGate({ rootDir: process.cwd() });
  assert.equal(
    res.ok,
    true,
    `nsh-i18n gate failed: hardcoded=${res.newViolations.join(', ')}; forbidden=${res.forbiddenTerms.map((v) => `${v.key}:${v.term}`).join(', ')}; overLimit=${res.conciseness.overLimit.map((v) => `${v.key}(${v.length})`).join(', ')}`,
  );
  assert.equal(res.forbiddenTerms.length, 0);
  assert.equal(res.conciseness.overCeiling.length, 0);
  assert.equal(res.conciseness.overLimit.length, 0);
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
