import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const NSH_SRC = join(ROOT, 'apps/nsh/src');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'target', '.nsh', 'native']);

const STANDARD_EDITING_SHORTCUTS = ['mod+v', 'mod+c', 'mod+x', 'mod+a', 'mod+z', 'mod+shift+z'];

function walkTsFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkTsFiles(full, out);
    } else if (entry.endsWith('.ts') || entry.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

function extractBalancedCall(source, openParenIdx) {
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = openParenIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (quote !== null) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return source.slice(openParenIdx, i + 1);
    }
  }
  return source.slice(openParenIdx);
}

export function findEditingKeymapHijackViolations(source, fileLabel) {
  const violations = [];
  const bindRe = /\bkeymap\.bind\s*\(/g;
  for (const match of source.matchAll(bindRe)) {
    const startIdx = match.index ?? 0;
    const openParen = source.indexOf('(', startIdx);
    if (openParen < 0) continue;
    const callText = extractBalancedCall(source, openParen);
    if (!/\bwhen\s*:\s*["']always["']/.test(callText)) continue;
    if (/\bpassThrough\s*:\s*true\b/.test(callText)) continue;
    for (const shortcut of STANDARD_EDITING_SHORTCUTS) {
      const escaped = shortcut.replaceAll('+', '\\+');
      const keyRe = new RegExp(`["']${escaped}["']`, 'i');
      if (keyRe.test(callText)) {
        const line = source.slice(0, startIdx).split('\n').length;
        violations.push(
          `${fileLabel}:${line}: keymap.bind binds standard editing shortcut "${shortcut}" with when:"always" without passThrough:true`,
        );
      }
    }
  }
  return violations;
}

test('detector blocks all standard editing shortcuts bound with when:"always" unless passThrough:true', () => {
  for (const shortcut of STANDARD_EDITING_SHORTCUTS) {
    const direct = `keymap.bind("${shortcut}", handler, { when: "always" });`;
    assert.equal(findEditingKeymapHijackViolations(direct, 'fixture.tsx').length, 1, shortcut);

    const mapForm = `keymap.bind({ "${shortcut}": handler }, { when: "always", overFocused: true });`;
    assert.equal(findEditingKeymapHijackViolations(mapForm, 'fixture.tsx').length, 1, shortcut);

    const passThrough = `keymap.bind("${shortcut}", handler, { when: "always", passThrough: true });`;
    assert.deepEqual(findEditingKeymapHijackViolations(passThrough, 'fixture.tsx'), [], shortcut);

    const scoped = `keymap.bind("${shortcut}", handler);`;
    assert.deepEqual(findEditingKeymapHijackViolations(scoped, 'fixture.tsx'), [], shortcut);
  }
});

test('apps/nsh/src does not hijack standard editing keymaps with when:"always" without passThrough:true', () => {
  const violations = [];
  for (const file of walkTsFiles(NSH_SRC)) {
    const rel = relative(ROOT, file);
    violations.push(...findEditingKeymapHijackViolations(readFileSync(file, 'utf8'), rel));
  }
  assert.deepEqual(
    violations,
    [],
    `Found standard editing keymap hijacks in apps/nsh/src:\n${violations.join('\n')}`,
  );
});
