import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function analyzePngPixels(pngBuffer) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!pngBuffer || pngBuffer.length < 33 || !pngBuffer.subarray(0, 8).equals(signature)) {
    throw new Error('Invalid PNG buffer');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];

  while (offset + 12 <= pngBuffer.length) {
    const length = pngBuffer.readUInt32BE(offset);
    const type = pngBuffer.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > pngBuffer.length) break;
    const data = pngBuffer.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(
      `Unsupported PNG format: ${width}x${height} bitDepth=${bitDepth} colorType=${colorType}`,
    );
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  const raw = Buffer.alloc(height * stride);

  for (let y = 0; y < height; y += 1) {
    const inRowStart = y * (1 + stride);
    const filter = inflated[inRowStart];
    const outRowStart = y * stride;
    const prevRowStart = (y - 1) * stride;

    for (let x = 0; x < stride; x += 1) {
      const val = inflated[inRowStart + 1 + x];
      const left = x >= bpp ? raw[outRowStart + x - bpp] : 0;
      const up = y > 0 ? raw[prevRowStart + x] : 0;
      const upLeft = y > 0 && x >= bpp ? raw[prevRowStart + x - bpp] : 0;
      let recon = val;
      if (filter === 1) recon = (val + left) & 0xff;
      else if (filter === 2) recon = (val + up) & 0xff;
      else if (filter === 3) recon = (val + Math.floor((left + up) / 2)) & 0xff;
      else if (filter === 4) recon = (val + paethPredictor(left, up, upLeft)) & 0xff;
      raw[outRowStart + x] = recon;
    }
  }

  const stepX = Math.max(1, Math.floor(width / 64));
  const stepY = Math.max(1, Math.floor(height / 64));
  const counts = new Map();
  let totalSamples = 0;

  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      const idx = y * stride + x * bpp;
      const r = raw[idx];
      const g = raw[idx + 1];
      const b = raw[idx + 2];
      const key = `${r},${g},${b}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      totalSamples += 1;
    }
  }

  let maxCount = 0;
  let dominantColor = '';
  for (const [key, count] of counts.entries()) {
    if (count > maxCount) {
      maxCount = count;
      dominantColor = key;
    }
  }

  const nonDominantRatio = totalSamples > 0 ? (totalSamples - maxCount) / totalSamples : 0;
  const uniqueSamples = counts.size;
  const isBlank = uniqueSamples <= 2 || nonDominantRatio < 0.005;

  return {
    width,
    height,
    totalSamples,
    uniqueSamples,
    dominantColor,
    nonDominantRatio: Number(nonDominantRatio.toFixed(4)),
    isBlank,
  };
}

export class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.exceptions = [];
    this.consoleErrors = [];
  }

  async connect(timeoutMs = 10_000) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`CDP connect timeout: ${this.wsUrl}`)),
        timeoutMs,
      );
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket error: ${err?.message ?? 'unknown'}`));
      });
      ws.addEventListener('message', (event) => {
        const msg = JSON.parse(String(event.data));
        if (msg.id !== undefined) {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            if (msg.error) entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
            else entry.resolve(msg.result);
          }
          return;
        }
        if (msg.method === 'Runtime.exceptionThrown') {
          const details = msg.params?.exceptionDetails;
          const text = details?.exception?.description || details?.text || 'Uncaught exception';
          this.exceptions.push(text);
        } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
          const args = (msg.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ');
          this.consoleErrors.push(args || 'console.error');
        }
      });
    });
  }

  send(method, params = {}, timeoutMs = 15_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout calling ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
    }
  }
}

export async function discoverPageTarget(cdpPort, expectOrigin, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const listUrl = `http://127.0.0.1:${cdpPort}/json`;
  let lastTargets = [];
  let lastError = null;

  while (Date.now() < deadline) {
    try {
      const resp = await fetch(listUrl);
      if (resp.ok) {
        lastError = null;
        const targets = await resp.json();
        lastTargets = targets;
        const pageTargets = targets.filter(
          (t) =>
            t.type === 'page' &&
            typeof t.webSocketDebuggerUrl === 'string' &&
            !String(t.url || '').startsWith('devtools://'),
        );
        const matched = expectOrigin
          ? pageTargets.find((t) => String(t.url || '').startsWith(expectOrigin))
          : pageTargets[0];
        if (matched) return matched;
        if (pageTargets.length > 0 && !expectOrigin) return pageTargets[0];
      } else {
        lastError = `HTTP ${resp.status}`;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  throw new Error(
    `No matching WebView2 CDP page target at ${listUrl} (expectOrigin=${expectOrigin ?? 'any'}, lastError=${lastError ?? 'none'}). Last targets: ${JSON.stringify(lastTargets)}`,
  );
}

async function captureVersionFooter(cdp, href, versionOutPath) {
  const origin = new URL(href).origin;
  await cdp.send('Page.navigate', { url: `${origin}/app/account` });
  const deadline = Date.now() + 30_000;
  let text = null;
  while (Date.now() < deadline) {
    const res = await cdp.send('Runtime.evaluate', {
      expression:
        'document.querySelector(\'[data-testid="account-desktop-update-status"]\')?.innerText ?? null',
      returnByValue: true,
    });
    text = res.result?.value ?? null;
    if (text) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!text)
    return { ok: false, reason: 'the account footer never showed the desktop update status' };
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.mkdirSync(path.dirname(versionOutPath), { recursive: true });
  fs.writeFileSync(versionOutPath, Buffer.from(shot.data, 'base64'));
  return { ok: true, statusText: text };
}

export async function verifyWebView2OverCdp({
  cdpPort = 9222,
  expectOrigin = '',
  outPath,
  versionOutPath = '',
  timeoutMs = 30_000,
}) {
  const target = await discoverPageTarget(cdpPort, expectOrigin, timeoutMs);
  const cdp = new CdpSession(target.webSocketDebuggerUrl);
  await cdp.connect(timeoutMs);

  try {
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    const deadline = Date.now() + timeoutMs;
    let domState = null;

    while (Date.now() < deadline) {
      const evalRes = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const root = document.querySelector('#root');
          const boot = document.getElementById('boot');
          const rootText = (root?.innerText || '').trim();
          const bodyText = (document.body?.innerText || '').trim();
          const routeLoading =
            document.querySelector('[data-testid="route-loading"]') !== null ||
            (root !== null && root.querySelector('[aria-busy="true"]') !== null);
          const interactiveCount = root
            ? root.querySelectorAll('button, a, input, textarea, [role="button"]').length
            : 0;
          return {
            href: window.location.href,
            title: document.title,
            readyState: document.readyState,
            rootChildren: root ? root.childElementCount : 0,
            rootTextLength: rootText.length,
            textLength: rootText.length || bodyText.length,
            textPreview: (rootText || bodyText).slice(0, 200),
            bootPresent: boot !== null,
            routeLoading,
            interactiveCount,
          };
        })()`,
        returnByValue: true,
      });
      domState = evalRes?.result?.value ?? null;
      const effectiveTextLen = domState?.rootTextLength ?? domState?.textLength ?? 0;
      const bootSettled = domState?.bootPresent !== true;
      const routeReady = domState?.routeLoading !== true;
      const hasInteractive =
        domState?.interactiveCount === undefined || domState.interactiveCount > 0;
      if (
        domState &&
        domState.rootChildren > 0 &&
        effectiveTextLen > 0 &&
        bootSettled &&
        routeReady &&
        hasInteractive
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 400));
    }

    const finalTextLen = domState?.rootTextLength ?? domState?.textLength ?? 0;
    const finalRouteLoading = domState?.routeLoading === true;
    const finalInteractiveMissing =
      domState?.interactiveCount !== undefined && domState.interactiveCount === 0;
    if (
      !domState ||
      domState.rootChildren === 0 ||
      finalTextLen === 0 ||
      finalRouteLoading ||
      finalInteractiveMissing
    ) {
      if (outPath) {
        await cdp
          .send('Page.captureScreenshot', { format: 'png' })
          .then((shotRes) => {
            if (shotRes?.data) {
              fs.mkdirSync(path.dirname(outPath), { recursive: true });
              fs.writeFileSync(outPath, Buffer.from(shotRes.data, 'base64'));
            }
          })
          .catch(() => {});
      }
      throw new Error(
        `Cairn WebView2 #root is still loading, empty, or blank after ${timeoutMs}ms: ${JSON.stringify(domState)}`,
      );
    }

    if (cdp.exceptions.length > 0) {
      throw new Error(`Uncaught WebView2 runtime exception(s): ${cdp.exceptions.join(' | ')}`);
    }
    if (cdp.consoleErrors.length > 0) {
      throw new Error(`WebView2 console.error(s): ${cdp.consoleErrors.join(' | ')}`);
    }

    await cdp
      .send('Runtime.evaluate', {
        expression:
          'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))',
        awaitPromise: true,
        returnByValue: true,
      })
      .catch(() => {});

    let pngBuffer = null;
    let pixelStats = null;
    while (true) {
      const shotRes = await cdp.send('Page.captureScreenshot', { format: 'png' });
      pngBuffer = Buffer.from(shotRes.data, 'base64');
      pixelStats = analyzePngPixels(pngBuffer);
      if (!pixelStats.isBlank || Date.now() >= deadline) {
        break;
      }
      await new Promise((r) => setTimeout(r, Math.min(400, Math.max(50, deadline - Date.now()))));
    }

    if (outPath && pngBuffer) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, pngBuffer);
    }

    if (cdp.exceptions.length > 0) {
      throw new Error(`Uncaught WebView2 runtime exception(s): ${cdp.exceptions.join(' | ')}`);
    }
    if (cdp.consoleErrors.length > 0) {
      throw new Error(`WebView2 console.error(s): ${cdp.consoleErrors.join(' | ')}`);
    }

    if (!pixelStats || pixelStats.isBlank) {
      throw new Error(
        `Captured WebView2 screenshot is blank/monochrome: ${JSON.stringify(pixelStats)}; dom=${JSON.stringify(domState)}`,
      );
    }

    const versionFooter = versionOutPath
      ? await captureVersionFooter(cdp, domState.href, versionOutPath)
      : null;

    return {
      ok: true,
      versionFooter,
      href: domState.href,
      title: domState.title,
      rootChildren: domState.rootChildren,
      textLength: domState.textLength,
      textPreview: domState.textPreview,
      pixelStats,
      exceptions: cdp.exceptions,
      consoleErrors: cdp.consoleErrors,
    };
  } finally {
    cdp.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const getArg = (name, fallback = '') => {
    const idx = args.indexOf(name);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
  };

  const checkPng = getArg('--check-png');
  if (checkPng) {
    const buf = fs.readFileSync(checkPng);
    const stats = analyzePngPixels(buf);
    console.log(JSON.stringify(stats, null, 2));
    if (stats.isBlank) {
      throw new Error(`PNG ${checkPng} failed non-blank gate: ${JSON.stringify(stats)}`);
    }
    return;
  }

  const cdpPort = Number(getArg('--cdp-port', '9222'));
  const expectOrigin = getArg('--expect-origin', '');
  const outPath = getArg('--out', '02-windows-app-ui.png');
  const versionOutPath = getArg('--version-out', '');
  const summaryPath = getArg('--summary', '');
  const timeoutMs = Number(getArg('--timeout-ms', '30000'));

  const result = await verifyWebView2OverCdp({
    cdpPort,
    expectOrigin,
    outPath,
    versionOutPath,
    timeoutMs,
  });
  if (summaryPath) {
    fs.mkdirSync(path.dirname(summaryPath), { recursive: true });
    fs.writeFileSync(summaryPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify(result, null, 2));
}

const isEntry =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntry) {
  main().catch((err) => {
    console.error(err?.stack || err?.message || String(err));
    process.exit(1);
  });
}
