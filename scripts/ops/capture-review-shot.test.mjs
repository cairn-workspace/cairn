import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const OPS_DIR = path.dirname(fileURLToPath(import.meta.url));
const HELPER = path.join(OPS_DIR, 'capture-review-shot.mjs');

function runHelper(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HELPER, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('close', (code) => {
      resolve({ status: code ?? 1, stdout, stderr });
    });
  });
}

describe('capture-review-shot anti-cheat gate', () => {
  let server;
  let baseUrl;
  let tmpDir;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-shot-test-'));
    const pages = {
      '/login': '<html><body><main id="app"><h1>Sign in to Cairn</h1></main></body></html>',
      '/dark':
        '<html><body style="background:#151615;color:#ededed"><div id="panel" style="width:300px;height:120px;background:#1f201f">Dark Mode OK</div></body></html>',
      '/black-canvas':
        '<html><body><div id="desk"><canvas id="vnc" width="160" height="100"></canvas></div><script>const c=document.getElementById("vnc").getContext("2d");c.fillStyle="#000";c.fillRect(0,0,160,100);</script></body></html>',
      '/live-canvas':
        '<html><body><div id="desk"><canvas id="vnc" width="160" height="100"></canvas></div><script>const el=document.getElementById("vnc");const c=el.getContext("2d");["#111","#3b82f6","#10b981","#f59e0b","#ef4444","#a855f7"].forEach((col,i)=>{c.fillStyle=col;c.fillRect(i*25,0,25,100);});el.addEventListener("click",()=>{c.fillStyle="#fff";c.fillRect(10,10,80,80);});</script></body></html>',
    };
    server = http.createServer((req, res) => {
      const html = pages[req.url || '/'];
      if (!html) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects login screen unless --allow-unauthenticated is passed', async () => {
    const out = path.join(tmpDir, 'login.png');
    const rej = await runHelper(['--url', `${baseUrl}/login`, '--out', out]);
    assert.notEqual(rej.status, 0);
    const ok = await runHelper([
      '--url',
      `${baseUrl}/login`,
      '--out',
      out,
      '--allow-unauthenticated',
    ]);
    assert.equal(ok.status, 0, ok.stderr);
  });

  it('passes valid dark-mode UI without false positives', async () => {
    const out = path.join(tmpDir, 'dark.png');
    const res = await runHelper(['--url', `${baseUrl}/dark`, '--out', out, '--selector', '#panel']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.existsSync(out), true);
  });

  it('rejects black canvas and passes reactive canvas after input action', async () => {
    const blackOut = path.join(tmpDir, 'black.png');
    const bad = await runHelper([
      '--url',
      `${baseUrl}/black-canvas`,
      '--out',
      blackOut,
      '--expect-canvas',
      '#vnc',
    ]);
    assert.notEqual(bad.status, 0);

    const liveOut = path.join(tmpDir, 'live.png');
    const good = await runHelper([
      '--url',
      `${baseUrl}/live-canvas`,
      '--out',
      liveOut,
      '--expect-canvas',
      '#vnc',
      '--action',
      'click:#vnc',
    ]);
    assert.equal(good.status, 0, good.stderr);
    assert.equal(fs.existsSync(liveOut), true);
  });
});
