import assert from 'node:assert/strict';
import test from 'node:test';
import { constants, createDeflate } from 'node:zlib';
import { DESKTOP_SCREEN_SCRIPT } from '../../apps/nsh/src/lib/desktop-screen-script.ts';

const { drawZrleTile, createZrleReader, createByteQueue } = new Function(
  `${DESKTOP_SCREEN_SCRIPT}; return { drawZrleTile, createZrleReader, createByteQueue };`,
)();

const RED = [0, 0, 255];
const GREEN = [0, 255, 0];
const BLUE = [255, 0, 0];
const SEEN = { 4278190335: 'r', 4278255360: 'g', 4294901760: 'b' };

const rows = (pixels, wide) =>
  Array.from({ length: pixels.length / wide }, (_, y) =>
    Array.from(pixels.subarray(y * wide, (y + 1) * wide), (p) => SEEN[p] ?? '?').join(''),
  );
const drawn = (bytes, wide, high) => {
  const pixels = new Uint32Array(wide * high);
  const read = drawZrleTile(new Uint8Array(bytes), 0, { pixels, width: wide }, 0, 0, wide, high);
  assert.equal(read, bytes.length);
  return rows(pixels, wide);
};

test('each way a desktop packs a tile comes out as the same colours', () => {
  assert.deepEqual(drawn([0, ...RED, ...GREEN, ...BLUE, ...RED], 2, 2), ['rg', 'br']);
  assert.deepEqual(drawn([1, ...GREEN], 3, 2), ['ggg', 'ggg']);
  assert.deepEqual(
    drawn([2, ...RED, ...GREEN, 0b01010101, 0b01000000, 0b10101010, 0b10000000], 10, 2),
    ['rgrgrgrgrg', 'grgrgrgrgr'],
  );
  assert.deepEqual(drawn([3, ...RED, ...GREEN, ...BLUE, 0b00011000, 0b01000000], 5, 1), ['rgbrg']);
  assert.deepEqual(drawn([128, ...BLUE, 3, ...RED, 1], 3, 2), ['bbb', 'brr']);
  assert.deepEqual(drawn([130, ...RED, ...GREEN, 128, 2, 1, 129, 1], 3, 2), ['rrr', 'ggg']);
});

test('a run longer than one byte can say keeps counting', () => {
  assert.deepEqual(drawn([128, ...GREEN, 255, 44], 300, 1), ['g'.repeat(300)]);
});

test('one compressed stream carries every update of a session', async () => {
  const read = createZrleReader();
  const zlib = createDeflate();
  const packed = async (...bytes) => {
    zlib.write(Buffer.from(bytes));
    await new Promise((resolve) => zlib.flush(constants.Z_SYNC_FLUSH, resolve));
    return new Uint8Array(zlib.read());
  };
  const wide = await read(await packed(1, ...RED, 1, ...BLUE), 70, 2);
  assert.deepEqual(rows(wide, 70), Array(2).fill('r'.repeat(64) + 'b'.repeat(6)));
  assert.deepEqual(rows(await read(await packed(1, ...GREEN), 4, 1), 4), ['gggg']);
});

test('bytes are handed over in order however the network cuts them', async () => {
  const queue = createByteQueue();
  const asked = queue.take(5);
  queue.push(new Uint8Array([1, 2]));
  queue.push(new Uint8Array([3, 4, 5, 6, 7]));
  assert.deepEqual([...(await asked)], [1, 2, 3, 4, 5]);
  assert.deepEqual([...(await queue.take(2))], [6, 7]);
});
