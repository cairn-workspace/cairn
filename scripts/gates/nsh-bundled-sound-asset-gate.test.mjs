import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const NSH_SRC = join(ROOT, 'apps/nsh/src');
const VOICE_SOUNDS_PATH = join(NSH_SRC, 'lib/voice-sounds.ts');

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'target', '.nsh', 'native']);
const AUDIO_EXT = '(?:wav|mp3|ogg|m4a|aiff|flac|caf|aac)';
const BARE_AUDIO_ASSET_RE = new RegExp(
  `(["'\`])(?:\\.?\\/?assets\\/[^"'\`\\s]+\\.${AUDIO_EXT})\\1`,
  'gi',
);
const SOUND_OR_AUDIO_BARE_CALL_RE =
  /\b(?:Sound\.load|new\s+AudioPlayer)\s*\(\s*(["'`])(?!file:\/\/|https?:\/\/)[^"'`]*assets\/[^"'`]+\1/g;
const URL_AUDIO_IMPORT_RE = new RegExp(
  `^import\\s+[A-Za-z_$][\\w$]*\\s+from\\s+["'](\\.\\.\\/[^"']+\\.${AUDIO_EXT})\\?url["'];?`,
  'gm',
);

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

export function findBareBundledAudioViolations(source, fileLabel) {
  const violations = [];
  const lines = source.split('\n');
  lines.forEach((line, idx) => {
    for (const match of line.matchAll(BARE_AUDIO_ASSET_RE)) {
      violations.push(
        `${fileLabel}:${idx + 1}: bare audio asset string ${match[0]} (use ES module ?url import)`,
      );
    }
    for (const match of line.matchAll(SOUND_OR_AUDIO_BARE_CALL_RE)) {
      violations.push(
        `${fileLabel}:${idx + 1}: bare asset path passed to audio loader: ${match[0]}`,
      );
    }
  });
  return violations;
}

test('detector catches bare audio asset strings and Sound.load / AudioPlayer bare asset calls', () => {
  const bad = [
    'const x = "assets/sounds/dictation-start.wav";',
    'void Sound.load("assets/sounds/talk-start.wav");',
    'new AudioPlayer("assets/sounds/beep.mp3");',
  ].join('\n');
  const found = findBareBundledAudioViolations(bad, 'fixture.ts');
  assert.ok(found.length >= 3, `expected >= 3 violations, got ${found.length}`);

  const good = [
    'import startUrl from "../../assets/sounds/dictation-start.wav?url";',
    'void Sound.load(startUrl);',
    'new AudioPlayer("file:///tmp/reply.wav");',
  ].join('\n');
  assert.deepEqual(findBareBundledAudioViolations(good, 'fixture.ts'), []);
});

test('apps/nsh/src bans bare assets/* audio strings and bare Sound.load / AudioPlayer asset paths', () => {
  const violations = [];
  for (const file of walkTsFiles(NSH_SRC)) {
    const rel = relative(ROOT, file);
    violations.push(...findBareBundledAudioViolations(readFileSync(file, 'utf8'), rel));
  }
  assert.deepEqual(
    violations,
    [],
    `Found bare audio asset paths in apps/nsh/src:\n${violations.join('\n')}`,
  );
});

test('apps/nsh/src/lib/voice-sounds.ts bundles .wav assets via ?url imports and plays by default without a toggle', () => {
  assert.equal(
    existsSync(VOICE_SOUNDS_PATH),
    true,
    'expected apps/nsh/src/lib/voice-sounds.ts to exist',
  );
  const src = readFileSync(VOICE_SOUNDS_PATH, 'utf8');
  const imports = [...src.matchAll(URL_AUDIO_IMPORT_RE)].map((m) => m[1]);
  assert.ok(
    imports.length >= 4,
    `expected at least 4 ?url .wav imports in voice-sounds.ts, found ${imports.length}`,
  );
  for (const relImport of imports) {
    const resolved = resolve(dirname(VOICE_SOUNDS_PATH), relImport);
    assert.equal(existsSync(resolved), true, `imported sound asset does not exist: ${relImport}`);
  }
  assert.equal(
    src.includes('voicePrefs'),
    false,
    'voice-sounds.ts must play voice cues by default without gating on voicePrefs toggle',
  );
});
