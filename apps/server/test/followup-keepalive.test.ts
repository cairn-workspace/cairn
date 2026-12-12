import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { describe, expect, test } from 'vitest';
import {
  applyServerHttpTimeouts,
  SERVER_HEADERS_TIMEOUT_MS,
  SERVER_KEEP_ALIVE_TIMEOUT_MS,
} from '../src/lib/http-timeouts.js';

function spawnAsync(cmd: string, args: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

describe('s130: HTTP keep-alive timeouts and non-blocking follow-up', () => {
  test('applyServerHttpTimeouts raises keepAliveTimeout above 5s default with headersTimeout > keepAliveTimeout', () => {
    const srv: Server = createServer();
    try {
      applyServerHttpTimeouts(srv);
      expect(srv.keepAliveTimeout).toBe(SERVER_KEEP_ALIVE_TIMEOUT_MS);
      expect(srv.headersTimeout).toBe(SERVER_HEADERS_TIMEOUT_MS);
      expect(srv.keepAliveTimeout).toBeGreaterThanOrEqual(60_000);
      expect(srv.headersTimeout).toBeGreaterThan(srv.keepAliveTimeout);
    } finally {
      srv.close();
    }
  });

  test('non-blocking child process lets undici drain closed keep-alive socket before POST follow-up', async () => {
    const srv = spawn(
      process.execPath,
      [
        '-e',
        `const http = require('node:http');
         const s = http.createServer((req, res) => { res.end(JSON.stringify({ ok: true })); });
         s.keepAliveTimeout = 1000;
         s.listen(0, '127.0.0.1', () => console.log(s.address().port));`,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    try {
      const port = await new Promise<number>((resolve, reject) => {
        srv.stdout.once('data', (chunk) => resolve(Number(String(chunk).trim())));
        srv.once('error', reject);
      });
      const base = `http://127.0.0.1:${port}`;
      const r1 = await fetch(`${base}/records`);
      expect(r1.status).toBe(200);
      await r1.text();

      expect(await spawnAsync('sleep', ['2'])).toBe(0);

      const r2 = await fetch(`${base}/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'follow-up' }),
      });
      expect(r2.status).toBe(200);
      expect(await r2.json()).toEqual({ ok: true });
    } finally {
      srv.kill();
    }
  });
});
