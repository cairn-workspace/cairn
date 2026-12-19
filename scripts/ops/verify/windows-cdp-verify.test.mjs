import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodeRgbaPng(width, height, pixelFn) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = pixelFn(x, y);
      const off = rowStart + 1 + x * 4;
      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
      raw[off + 3] = a;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function startMockCdpServer({ domState, domSequence, pngBuffer, pngSequence, exceptions = [] }) {
  let shotIndex = 0;
  let domIndex = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/json') {
      const addr = server.address();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'page-1',
            type: 'page',
            title: domState.title,
            url: domState.href,
            webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/page-1`,
          },
        ]),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const sockets = new Set();
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const key = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    const sendFrame = (obj) => {
      const payload = Buffer.from(JSON.stringify(obj), 'utf8');
      const header =
        payload.length < 126
          ? Buffer.from([0x81, payload.length])
          : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
      socket.write(Buffer.concat([header, payload]));
    };

    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;
        const mask = masked ? buf.subarray(offset, offset + 4) : null;
        const data = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
        if (mask) {
          for (let i = 0; i < data.length; i += 1) data[i] ^= mask[i % 4];
        }
        buf = buf.subarray(offset + maskLen + len);
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.method === 'Runtime.enable') {
          sendFrame({ id: msg.id, result: {} });
          for (const ex of exceptions) {
            sendFrame({
              method: 'Runtime.exceptionThrown',
              params: { exceptionDetails: { text: ex } },
            });
          }
        } else if (msg.method === 'Page.enable') {
          sendFrame({ id: msg.id, result: {} });
        } else if (msg.method === 'Runtime.evaluate') {
          const currentDom =
            Array.isArray(domSequence) && domSequence.length > 0
              ? domSequence[Math.min(domIndex++, domSequence.length - 1)]
              : domState;
          sendFrame({ id: msg.id, result: { result: { value: currentDom } } });
        } else if (msg.method === 'Page.captureScreenshot') {
          const currentPng =
            Array.isArray(pngSequence) && pngSequence.length > 0
              ? pngSequence[Math.min(shotIndex, pngSequence.length - 1)]
              : pngBuffer;
          shotIndex += 1;
          sendFrame({ id: msg.id, result: { data: currentPng.toString('base64') } });
        } else {
          sendFrame({ id: msg.id, result: {} });
        }
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        close: () => {
          for (const s of sockets) s.destroy();
          server.closeAllConnections?.();
          server.close();
        },
      });
    });
  });
}

describe('windows-cdp-verify', () => {
  it('fails when PNG screenshot is solid white/monochrome', async () => {
    const { analyzePngPixels } = await import('./windows-cdp-verify.mjs');
    const whitePng = encodeRgbaPng(64, 64, () => [255, 255, 255, 255]);
    const stats = analyzePngPixels(whitePng);
    assert.equal(stats.isBlank, true);
    assert.equal(stats.uniqueSamples, 1);
  });

  it('passes when PNG screenshot has real UI contrast', async () => {
    const { analyzePngPixels } = await import('./windows-cdp-verify.mjs');
    const uiPng = encodeRgbaPng(64, 64, (x, y) =>
      x < 16 ? [244, 244, 244, 255] : y < 8 ? [31, 35, 40, 255] : [255, 255, 255, 255],
    );
    const stats = analyzePngPixels(uiPng);
    assert.equal(stats.isBlank, false);
    assert.ok(stats.uniqueSamples >= 3);
  });

  it('rejects empty #root or runtime exceptions via CDP and accepts valid rendered UI', async () => {
    const { verifyWebView2OverCdp } = await import('./windows-cdp-verify.mjs');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's301-cdp-test-'));
    try {
      const whitePng = encodeRgbaPng(64, 64, () => [255, 255, 255, 255]);
      const emptySrv = await startMockCdpServer({
        domState: {
          href: 'http://127.0.0.1:64202/',
          title: 'Cairn',
          rootChildren: 0,
          textLength: 0,
          textPreview: '',
        },
        pngBuffer: whitePng,
      });
      try {
        await assert.rejects(
          () =>
            verifyWebView2OverCdp({
              cdpPort: emptySrv.port,
              expectOrigin: 'http://127.0.0.1:64202',
              outPath: path.join(tmpDir, 'empty.png'),
              timeoutMs: 600,
            }),
          /#root is empty|blank/i,
        );
      } finally {
        emptySrv.close();
      }

      const uiPng = encodeRgbaPng(64, 64, (x, y) =>
        x < 16 ? [244, 244, 244, 255] : y < 8 ? [31, 35, 40, 255] : [255, 255, 255, 255],
      );
      const errSrv = await startMockCdpServer({
        domState: {
          href: 'http://127.0.0.1:64202/app',
          title: 'Cairn',
          rootChildren: 1,
          textLength: 42,
          textPreview: 'Cairn',
        },
        pngBuffer: uiPng,
        exceptions: ['Uncaught ReferenceError: broken is not defined'],
      });
      try {
        await assert.rejects(
          () =>
            verifyWebView2OverCdp({
              cdpPort: errSrv.port,
              expectOrigin: 'http://127.0.0.1:64202',
              outPath: path.join(tmpDir, 'err.png'),
              timeoutMs: 600,
            }),
          /runtime exception/i,
        );
      } finally {
        errSrv.close();
      }

      const okSrv = await startMockCdpServer({
        domState: {
          href: 'http://127.0.0.1:64202/app',
          title: 'Cairn',
          rootChildren: 2,
          textLength: 120,
          textPreview: '连接一个模型服务商即可开始使用 Cairn',
        },
        pngBuffer: uiPng,
      });
      try {
        const outFile = path.join(tmpDir, 'ok.png');
        const result = await verifyWebView2OverCdp({
          cdpPort: okSrv.port,
          expectOrigin: 'http://127.0.0.1:64202',
          outPath: outFile,
          timeoutMs: 600,
        });
        assert.equal(result.ok, true);
        assert.equal(result.rootChildren, 2);
        assert.equal(result.pixelStats.isBlank, false);
        assert.equal(fs.existsSync(outFile), true);
      } finally {
        okSrv.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('retries blank first-paint frames until UI paints and still fails if permanently blank', async () => {
    const { verifyWebView2OverCdp } = await import('./windows-cdp-verify.mjs');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's301-cdp-paint-'));
    try {
      const bgPng = encodeRgbaPng(64, 64, () => [251, 251, 251, 255]);
      const uiPng = encodeRgbaPng(64, 64, (x, y) =>
        x < 16 ? [244, 244, 244, 255] : y < 8 ? [31, 35, 40, 255] : [251, 251, 251, 255],
      );
      const retrySrv = await startMockCdpServer({
        domState: {
          href: 'http://127.0.0.1:64202/app',
          title: 'Cairn',
          rootChildren: 2,
          rootTextLength: 88,
          textLength: 88,
          textPreview: 'Cairn Workspace',
          bootPresent: false,
        },
        pngSequence: [bgPng, bgPng, uiPng],
      });
      try {
        const outFile = path.join(tmpDir, 'painted.png');
        const result = await verifyWebView2OverCdp({
          cdpPort: retrySrv.port,
          expectOrigin: 'http://127.0.0.1:64202',
          outPath: outFile,
          timeoutMs: 3_000,
        });
        assert.equal(result.ok, true);
        assert.equal(result.pixelStats.isBlank, false);
        assert.equal(fs.existsSync(outFile), true);
      } finally {
        retrySrv.close();
      }

      const stuckSrv = await startMockCdpServer({
        domState: {
          href: 'http://127.0.0.1:64202/app',
          title: 'Cairn',
          rootChildren: 1,
          rootTextLength: 10,
          textLength: 10,
          textPreview: 'Cairn',
          bootPresent: false,
        },
        pngBuffer: bgPng,
      });
      try {
        const diagFile = path.join(tmpDir, 'stuck-blank.png');
        await assert.rejects(
          () =>
            verifyWebView2OverCdp({
              cdpPort: stuckSrv.port,
              expectOrigin: 'http://127.0.0.1:64202',
              outPath: diagFile,
              timeoutMs: 900,
            }),
          /blank\/monochrome/i,
        );
        assert.equal(fs.existsSync(diagFile), true);
      } finally {
        stuckSrv.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('waits past route-loading skeleton until real interactive UI mounts and fails if stuck loading', async () => {
    const { verifyWebView2OverCdp } = await import('./windows-cdp-verify.mjs');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's301-cdp-route-'));
    try {
      const uiPng = encodeRgbaPng(64, 64, (x, y) =>
        x < 16 ? [244, 244, 244, 255] : y < 8 ? [31, 35, 40, 255] : [251, 251, 251, 255],
      );
      const loadingThenReadySrv = await startMockCdpServer({
        domState: {
          href: 'http://127.0.0.1:64202/',
          title: 'Cairn',
        },
        domSequence: [
          {
            href: 'http://127.0.0.1:64202/',
            title: 'Cairn',
            rootChildren: 1,
            rootTextLength: 8,
            textLength: 8,
            textPreview: 'Loading…',
            bootPresent: false,
            routeLoading: true,
            interactiveCount: 0,
          },
          {
            href: 'http://127.0.0.1:64202/app',
            title: 'Cairn',
            rootChildren: 2,
            rootTextLength: 140,
            textLength: 140,
            textPreview: 'Cairn Workspace New Task Settings',
            bootPresent: false,
            routeLoading: false,
            interactiveCount: 6,
          },
        ],
        pngBuffer: uiPng,
      });
      try {
        const outFile = path.join(tmpDir, 'ready.png');
        const result = await verifyWebView2OverCdp({
          cdpPort: loadingThenReadySrv.port,
          expectOrigin: 'http://127.0.0.1:64202',
          outPath: outFile,
          timeoutMs: 3_000,
        });
        assert.equal(result.ok, true);
        assert.equal(result.href, 'http://127.0.0.1:64202/app');
        assert.ok(result.textLength >= 100);
      } finally {
        loadingThenReadySrv.close();
      }

      const stuckLoadingSrv = await startMockCdpServer({
        domState: {
          href: 'http://127.0.0.1:64202/',
          title: 'Cairn',
          rootChildren: 1,
          rootTextLength: 8,
          textLength: 8,
          textPreview: 'Loading…',
          bootPresent: false,
          routeLoading: true,
          interactiveCount: 0,
        },
        pngBuffer: uiPng,
      });
      try {
        await assert.rejects(
          () =>
            verifyWebView2OverCdp({
              cdpPort: stuckLoadingSrv.port,
              expectOrigin: 'http://127.0.0.1:64202',
              outPath: path.join(tmpDir, 'stuck-loading.png'),
              timeoutMs: 900,
            }),
          /still loading|empty or blank/i,
        );
      } finally {
        stuckLoadingSrv.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('lists every Tauri generate_handler command in allow-cairn-commands ACL', () => {
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
    const libRs = fs.readFileSync(path.join(repoRoot, 'apps/tauri/src-tauri/src/lib.rs'), 'utf8');
    const handlerMatch = /tauri::generate_handler!\[([\s\S]*?)\]/.exec(libRs);
    assert.ok(handlerMatch, 'expected tauri::generate_handler![...] in lib.rs');
    const registeredCommands = handlerMatch[1]
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => entry.split('::').pop());

    const toml = fs.readFileSync(
      path.join(repoRoot, 'apps/tauri/src-tauri/permissions/cairn-commands.toml'),
      'utf8',
    );
    const allowBlock =
      /identifier = "allow-cairn-commands"[\s\S]*?commands\.allow = \[([\s\S]*?)\]/.exec(toml);
    assert.ok(allowBlock, 'expected allow-cairn-commands permission block in cairn-commands.toml');
    const allowed = new Set([...allowBlock[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]));

    const missing = registeredCommands.filter((cmd) => !allowed.has(cmd));
    assert.deepEqual(
      missing,
      [],
      `Commands registered in lib.rs but missing from allow-cairn-commands ACL: ${missing.join(', ')}`,
    );
  });
});
