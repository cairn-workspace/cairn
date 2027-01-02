import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isPromptApprovalPath } from './prompt-approval-gate.mjs';

const APP = join(dirname(fileURLToPath(import.meta.url)), '../../apps/nsh');
const read = (path) => readFileSync(join(APP, path), 'utf8');

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith('.tsx') ? [path] : [];
  });
}

const filesWith = (pattern) =>
  sources(join(APP, 'src'))
    .filter(
      (path) =>
        !relative(APP, path).startsWith('src/mobile/') &&
        !relative(APP, path).endsWith('.mobile.tsx'),
    )
    .filter((path) => pattern.test(readFileSync(path, 'utf8')))
    .map((path) => relative(APP, path))
    .sort();

test('every message box on the desktop is the one shared composer', () => {
  assert.deepEqual(filesWith(/<RichEditor\b/), ['src/ui/composer-editor.tsx']);
  assert.deepEqual(filesWith(/<ComposerEditor\b/), [
    'src/features/conversation/SharedComposerShell.tsx',
  ]);
  assert.deepEqual(filesWith(/<SharedComposerShell\b/), [
    'src/features/conversation/InlineComposer.tsx',
    'src/features/conversation/QuestionComposerBridge.tsx',
    'src/features/conversation/message-box.tsx',
  ]);
  assert.deepEqual(filesWith(/<MessageBox\b/), [
    'src/features/conversation/ConversationPane.tsx',
    'src/features/conversation/SideChatTab.tsx',
    'src/features/shell/StageCoordinatorPortal.tsx',
    'src/features/tasks/TaskThreadTab.tsx',
  ]);
  assert.deepEqual(filesWith(/<InlineComposer\b/), [
    'src/features/conversation/ConversationComposer.tsx',
    'src/features/preview/AnnotatedPage.tsx',
  ]);
});

test('the glass, corner and shadow of the composer are the approved ones', () => {
  const tokens = read('src/ui/surface-tokens.ts');
  for (const line of [
    '  composer: { ...GLASS, borderRadius: 18, boxShadow: COMPOSER_SHADOW },',
    '  ? { glassEffect: "regular interactive", backdropFilter: BEHIND_GLASS, borderCurve: "continuous" }',
    'const BEHIND_GLASS = "blur(24px) saturate(1.8)";',
    'const COMPOSER_SHADOW = "0 1px 8px -8px #0000001a, 0 4px 12px #0000000d, 0 -8px 64px 8px #0000000d";',
    '        glassEffect: "regular interactive",',
  ]) {
    assert.ok(tokens.includes(`${line}\n`), line);
  }
});

test('a message box is one row while its words fit and two rows when they do not', () => {
  const box = read('src/features/conversation/message-box.tsx');
  assert.match(box, /const singleRow = \(\) => \{[^}]*?return !composerNeedsTwoRows\(/);
  assert.match(box, /singleRow=\{box\.singleRow\(\)\}/);
});

test('the files that draw the composer, and this test, need the approval of the owner', () => {
  for (const path of [
    'apps/nsh/src/features/conversation/SharedComposerShell.tsx',
    'apps/nsh/src/features/conversation/InlineComposer.tsx',
    'apps/nsh/src/ui/composer-editor.tsx',
    'apps/nsh/src/lib/composer-layout.ts',
    'scripts/gates/nsh-composer-lock.test.mjs',
  ]) {
    assert.ok(isPromptApprovalPath(path), path);
    readFileSync(join(APP, '../..', path));
  }
});
