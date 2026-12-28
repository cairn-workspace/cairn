import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkNshMarkdownSingleSource } from './nsh-markdown-single-source-gate.mjs';

function makeTempRepo() {
  return mkdtempSync(join(tmpdir(), 'nsh-md-gate-'));
}

test('repo passes nsh-markdown-single-source-gate with zero raw TextView JSX outside markdown.tsx', () => {
  const result = checkNshMarkdownSingleSource();
  assert.equal(result.ok, true, result.message);
});

test('gate fails on raw <TextView markdown=...> outside apps/nsh/src/ui/markdown.tsx', () => {
  const root = makeTempRepo();
  try {
    mkdirSync(join(root, 'apps/nsh/src/components'), { recursive: true });
    writeFileSync(
      join(root, 'apps/nsh/src/components/Leaky.tsx'),
      'export const Leaky = () => <TextView markdown="hi" />;\n',
    );
    const result = checkNshMarkdownSingleSource(root);
    assert.equal(result.ok, false);
    assert.equal(result.violations.length, 1);
    assert.equal(result.violations[0].file, 'apps/nsh/src/components/Leaky.tsx');
    assert.equal(result.violations[0].line, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('gate fails on raw <TextView document=...> outside markdown.tsx and allows markdown.tsx and TextViewProps', () => {
  const root = makeTempRepo();
  try {
    mkdirSync(join(root, 'apps/nsh/src/ui'), { recursive: true });
    mkdirSync(join(root, 'apps/nsh/src/components'), { recursive: true });
    writeFileSync(
      join(root, 'apps/nsh/src/ui/markdown.tsx'),
      'export const MarkdownBody = () => <TextView markdown="ok" />;\n',
    );
    writeFileSync(
      join(root, 'apps/nsh/src/components/TypesOnly.tsx'),
      'export type Foo = Omit<TextViewProps, "markdown">;\n',
    );
    assert.equal(checkNshMarkdownSingleSource(root).ok, true);

    writeFileSync(
      join(root, 'apps/nsh/src/components/DocView.tsx'),
      'export const DocView = () => <TextView\n  document={doc}\n/>;\n',
    );
    const result = checkNshMarkdownSingleSource(root);
    assert.equal(result.ok, false);
    assert.equal(result.violations.length, 1);
    assert.equal(result.violations[0].file, 'apps/nsh/src/components/DocView.tsx');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
