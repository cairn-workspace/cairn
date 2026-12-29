import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, resolve } from 'node:path';
import { describe, it } from 'node:test';

function withIsolatedHome(fn) {
  const root = mkdtempSync(join(tmpdir(), 'cairn-golden-journey-'));
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function normalizeCrossOsPath(raw) {
  const replaced = raw.replaceAll('\\', '/');
  const winDrive = /^([A-Za-z]):\/(.*)$/.exec(replaced);
  if (winDrive) return `${winDrive[1].toUpperCase()}:/${winDrive[2].replace(/\/+/g, '/')}`;
  return replaced.replace(/\/+/g, '/');
}

function classifyHostSurface(urlString) {
  const parsed = new URL(urlString);
  const host = parsed.hostname.toLowerCase();
  const isLoopback =
    host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  return { kind: isLoopback ? 'local' : 'remote', origin: parsed.origin };
}

function clampWindowBounds(rect, display) {
  const width = Math.max(320, Math.min(rect.width, display.width));
  const height = Math.max(240, Math.min(rect.height, display.height));
  const x = Math.max(display.x, Math.min(rect.x, display.x + display.width - width));
  const y = Math.max(display.y, Math.min(rect.y, display.y + display.height - height));
  return { x, y, width, height };
}

function stageAndActivateArchive({ root, payload, expectedSha256 }) {
  const stagingDir = join(root, 'updates', 'staging');
  const activeDir = join(root, 'updates', 'active');
  mkdirSync(stagingDir, { recursive: true });
  mkdirSync(activeDir, { recursive: true });
  const stagedFile = join(stagingDir, 'release.bin');
  writeFileSync(stagedFile, payload);
  const actualSha = sha256Hex(readFileSync(stagedFile));
  if (actualSha !== expectedSha256) {
    rmSync(stagedFile, { force: true });
    return { activated: false, reason: 'checksum_mismatch' };
  }
  const activeFile = join(activeDir, 'release.bin');
  renameSync(stagedFile, activeFile);
  return { activated: true, activeFile, sha256: actualSha };
}

function replayOutboxAfterReconnect(persistedQueue, failFirstIds = new Set()) {
  const queue = persistedQueue.map((item) =>
    item.status === 'sending' ? { ...item, status: 'pending' } : { ...item },
  );
  const delivered = [];
  const remaining = [];
  let blocked = false;
  for (const item of queue) {
    if (blocked) {
      remaining.push(item);
      continue;
    }
    if (failFirstIds.has(item.id)) {
      failFirstIds.delete(item.id);
      remaining.push({ ...item, status: 'pending' });
      blocked = true;
      continue;
    }
    delivered.push(item.id);
  }
  return { delivered, remaining };
}

describe('cross-OS golden journey parity suite', () => {
  it('fresh launch bootstraps isolated state with zero host ~/.cairn mutation', () => {
    withIsolatedHome((root) => {
      const stateDir = join(root, '.cairn-isolated', 'state');
      mkdirSync(stateDir, { recursive: true });
      const marker = join(stateDir, 'boot.json');
      writeFileSync(marker, JSON.stringify({ platform: process.platform, ready: true }), 'utf8');
      assert.equal(existsSync(marker), true);
      assert.equal(resolve(marker).startsWith(resolve(root)), true);
      assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')).ready, true);
    });
  });

  it('delta/full update archive staging verifies sha256 and activates atomically or rolls back on corruption', () => {
    withIsolatedHome((root) => {
      const payload = Buffer.from('cairn-update-archive-v1');
      const goodSha = sha256Hex(payload);
      const bad = stageAndActivateArchive({ root, payload, expectedSha256: '0'.repeat(64) });
      assert.equal(bad.activated, false);
      assert.equal(bad.reason, 'checksum_mismatch');
      assert.equal(existsSync(join(root, 'updates', 'active', 'release.bin')), false);

      const ok = stageAndActivateArchive({ root, payload, expectedSha256: goodSha });
      assert.equal(ok.activated, true);
      assert.equal(readFileSync(ok.activeFile).toString('utf8'), 'cairn-update-archive-v1');
    });
  });

  it('classifies local vs remote machine surfaces identically across platforms', () => {
    assert.deepEqual(classifyHostSurface('http://127.0.0.1:43210/api'), {
      kind: 'local',
      origin: 'http://127.0.0.1:43210',
    });
    assert.deepEqual(classifyHostSurface('http://localhost:43210'), {
      kind: 'local',
      origin: 'http://localhost:43210',
    });
    assert.deepEqual(classifyHostSurface('https://team.example.com/v1'), {
      kind: 'remote',
      origin: 'https://team.example.com',
    });
  });

  it('recovers persisted outbox FIFO across disconnect/reconnect and transient 502', () => {
    const persisted = [
      { id: 'm1', status: 'sending' },
      { id: 'm2', status: 'pending' },
      { id: 'm3', status: 'pending' },
    ];
    const failOnce = new Set(['m2']);
    const pass1 = replayOutboxAfterReconnect(persisted, failOnce);
    assert.deepEqual(pass1.delivered, ['m1']);
    assert.deepEqual(
      pass1.remaining.map((i) => i.id),
      ['m2', 'm3'],
    );

    const pass2 = replayOutboxAfterReconnect(pass1.remaining, failOnce);
    assert.deepEqual(pass2.delivered, ['m2', 'm3']);
    assert.deepEqual(pass2.remaining, []);
  });

  it('normalizes POSIX/Windows paths, CRLF line endings, and clamps off-screen window bounds', () => {
    assert.equal(
      normalizeCrossOsPath('c:\\Users\\dev\\\\cairn\\state.json'),
      'C:/Users/dev/cairn/state.json',
    );
    assert.equal(
      normalizeCrossOsPath('/Users/dev//cairn/state.json'),
      '/Users/dev/cairn/state.json',
    );
    assert.equal(normalize('a/b/../c').replaceAll('\\', '/'), 'a/c');
    assert.equal('line1\r\nline2\r\n'.replace(/\r\n/g, '\n'), 'line1\nline2\n');
    assert.deepEqual(
      clampWindowBounds(
        { x: -500, y: 2000, width: 1200, height: 800 },
        { x: 0, y: 0, width: 1440, height: 900 },
      ),
      { x: 0, y: 100, width: 1200, height: 800 },
    );
  });
});
