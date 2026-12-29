import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  buildRemoteVerifyScript,
  parseArgs,
  runMacminiNshVerify,
  validatePngBuffer,
  validatePngDir,
} from './macmini-nsh-verify.mjs';

function makePng(width, height, totalBytes = 6000) {
  const buf = Buffer.alloc(totalBytes, 0x11);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

test('parseArgs accepts screenshot and record modes with optional --ref and --out', () => {
  const shot = parseArgs(['screenshot', 'test/chat.test.tsx', '--ref', 'HEAD', '--out', '/tmp/s1']);
  assert.equal(shot.mode, 'screenshot');
  assert.equal(shot.testRelPath, 'test/chat.test.tsx');
  assert.equal(shot.ref, 'HEAD');
  assert.equal(shot.outDir, '/tmp/s1');

  const rec = parseArgs(['record', 'test/chat.test.tsx', '--duration', '15', '--dry-run']);
  assert.equal(rec.mode, 'record');
  assert.equal(rec.durationSec, 15);
  assert.equal(rec.ref, null);
  assert.equal(rec.dryRun, true);
});

test('parseArgs rejects invalid mode, traversal paths, and invalid duration', () => {
  assert.throws(() => parseArgs(['invalid', 'test/chat.test.tsx']), /Mode must be/);
  assert.throws(() => parseArgs(['screenshot', '../escape.tsx']), /clean relative path/);
  assert.throws(() => parseArgs(['screenshot', '/abs/path.tsx']), /clean relative path/);
  assert.throws(() => parseArgs(['record', 'test/chat.test.tsx', '--duration', '1']), /Duration/);
});

test('validatePngBuffer accepts real native PNGs and rejects tiny, non-PNG, or 1440x900 legacy files', () => {
  const ok = validatePngBuffer(makePng(1280, 800, 8192), 'good.png');
  assert.equal(ok.ok, true);
  assert.equal(ok.width, 1280);
  assert.equal(ok.height, 800);

  assert.equal(validatePngBuffer(makePng(1440, 900, 8192), 'legacy.png').ok, false);
  assert.equal(validatePngBuffer(makePng(1280, 800, 1024), 'tiny.png').ok, false);
  assert.equal(validatePngBuffer(Buffer.alloc(8192, 0x00), 'bad.png').ok, false);
});

test('validatePngDir validates real PNG outputs and ignores contact-sheet.png', () => {
  const dir = mkdtempSync(join(tmpdir(), 'macmini-verify-test-'));
  try {
    writeFileSync(join(dir, 'after.png'), makePng(1200, 760, 7000));
    writeFileSync(join(dir, 'contact-sheet.png'), Buffer.from('ignored'));
    const res = validatePngDir(dir);
    assert.equal(res.ok, true);
    assert.equal(res.files.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildRemoteVerifyScript enforces isolated detached worktree, mutex lock, and local patch apply', () => {
  const script = buildRemoteVerifyScript({
    mode: 'screenshot',
    runId: 'test-1',
    testRelPath: 'test/sidebar.test.tsx',
    ref: null,
    durationSec: 12,
    useLocalPatch: true,
  });
  assert.match(script, /LOCK_DIR="\/tmp\/cairn-qa-macmini-nsh\.lock"/);
  assert.match(script, /git -C "\$REPO_DIR" worktree add --detach "\$WORKTREE"/);
  assert.match(script, /git -C "\$WORKTREE" apply --whitespace=nowarn/);
  assert.match(script, /nsh test --target macos "test\/sidebar\.test\.tsx"/);
  assert.match(script, /trap cleanup EXIT INT TERM/);
});

test('runMacminiNshVerify dry-run returns planned remote script without executing ssh', () => {
  let called = false;
  const res = runMacminiNshVerify(parseArgs(['screenshot', 'test/sidebar.test.tsx', '--dry-run']), {
    exec: () => {
      called = true;
      return '';
    },
    log: () => {},
  });
  assert.equal(called, false);
  assert.equal(res.ok, true);
  assert.equal(res.dryRun, true);
});
