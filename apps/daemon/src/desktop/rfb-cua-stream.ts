import { Duplex } from 'node:stream';
import { deflateSync, inflateSync } from 'node:zlib';
import type { ComputerScreenConnection } from '../browser/agent-browser-stream.js';

const RFB_BANNER = Buffer.from('RFB 003.008\n', 'ascii');
const ENCODING_RAW = 0;
const ENCODING_ZLIB = 6;
const ENCODING_TIGHT_PNG = -260;
const MAX_TIGHT_PNG_BYTES = 0x3fffff;
const MAX_PNG_DIMENSION = 16_384;
const MAX_PNG_PIXELS = 33_554_432;
const MAX_INBOUND_BYTES = 1_048_576;

export interface DesktopCaptureFrame {
  readonly width: number;
  readonly height: number;
  readonly screenWidth?: number;
  readonly screenHeight?: number;
  readonly png: Buffer;
}

export interface CuaRfbStreamOptions {
  readonly kind: 'view' | 'control';
  readonly signal: AbortSignal;
  readonly name?: string;
  readonly minFrameIntervalMs?: number;
  readonly captureFrame: () => Promise<DesktopCaptureFrame>;
  readonly dispatchInput?: (tool: string, args: Record<string, unknown>) => Promise<void>;
}

interface RfbPixelFormat {
  bitsPerPixel: number;
  depth: number;
  bigEndian: boolean;
  trueColor: boolean;
  redMax: number;
  greenMax: number;
  blueMax: number;
  redShift: number;
  greenShift: number;
  blueShift: number;
}

const DEFAULT_PIXEL_FORMAT: RfbPixelFormat = {
  bitsPerPixel: 32,
  depth: 24,
  bigEndian: false,
  trueColor: true,
  redMax: 255,
  greenMax: 255,
  blueMax: 255,
  redShift: 16,
  greenShift: 8,
  blueShift: 0,
};

function compactLength(length: number): number[] {
  if (length < 0 || length > MAX_TIGHT_PNG_BYTES) {
    throw new Error(`TightPNG payload out of range (${length} bytes)`);
  }
  if (length < 0x80) return [length];
  if (length < 0x4000) return [(length & 0x7f) | 0x80, length >> 7];
  return [(length & 0x7f) | 0x80, ((length >> 7) & 0x7f) | 0x80, length >> 14];
}

function tightPngBody(png: Buffer): Buffer {
  return Buffer.concat([Buffer.from([0xa0, ...compactLength(png.length)]), png]);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decodes an 8-bit non-interlaced RGB (2) or RGBA (6) PNG into RGBA bytes using built-in node:zlib. */
export function decodePngRgba(png: Buffer): { width: number; height: number; rgba: Buffer } {
  if (png.length < 33 || png.readUInt32BE(0) !== 0x89504e47) {
    throw new Error('invalid PNG signature');
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlaceMethod = -1;
  const idatParts: Buffer[] = [];
  while (offset + 8 <= png.length) {
    const len = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > png.length) break;
    const chunk = png.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      if (chunk.length < 13) {
        throw new Error('truncated PNG IHDR');
      }
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk.readUInt8(8);
      colorType = chunk.readUInt8(9);
      interlaceMethod = chunk.readUInt8(12);
    } else if (type === 'IDAT') {
      idatParts.push(chunk);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }
  if (
    width <= 0 ||
    height <= 0 ||
    width > MAX_PNG_DIMENSION ||
    height > MAX_PNG_DIMENSION ||
    width * height > MAX_PNG_PIXELS ||
    bitDepth !== 8 ||
    (colorType !== 6 && colorType !== 2) ||
    interlaceMethod !== 0
  ) {
    throw new Error(
      `unsupported PNG format (${width}x${height}, depth=${bitDepth}, type=${colorType}, interlace=${interlaceMethod})`,
    );
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const expectedRawBytes = height * (1 + stride);
  const raw = inflateSync(Buffer.concat(idatParts), { maxOutputLength: expectedRawBytes });
  if (raw.length < expectedRawBytes) {
    throw new Error('truncated PNG scanlines');
  }

  const unfiltered = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (1 + stride)] ?? 0;
    if (filter > 4) {
      throw new Error(`unsupported PNG filter (${filter})`);
    }
    const srcOff = y * (1 + stride) + 1;
    const dstOff = y * stride;
    const prevOff = (y - 1) * stride;
    for (let i = 0; i < stride; i += 1) {
      const x = raw[srcOff + i] ?? 0;
      const a = i >= bpp ? (unfiltered[dstOff + i - bpp] ?? 0) : 0;
      const b = y > 0 ? (unfiltered[prevOff + i] ?? 0) : 0;
      const c = y > 0 && i >= bpp ? (unfiltered[prevOff + i - bpp] ?? 0) : 0;
      let recon = x;
      if (filter === 1) recon = (x + a) & 0xff;
      else if (filter === 2) recon = (x + b) & 0xff;
      else if (filter === 3) recon = (x + ((a + b) >>> 1)) & 0xff;
      else if (filter === 4) recon = (x + paethPredictor(a, b, c)) & 0xff;
      unfiltered[dstOff + i] = recon;
    }
  }

  if (bpp === 4) return { width, height, rgba: unfiltered };
  const rgba = Buffer.alloc(width * height * 4);
  for (let p = 0, q = 0; p < unfiltered.length; p += 3, q += 4) {
    rgba[q] = unfiltered[p] ?? 0;
    rgba[q + 1] = unfiltered[p + 1] ?? 0;
    rgba[q + 2] = unfiltered[p + 2] ?? 0;
    rgba[q + 3] = 255;
  }
  return { width, height, rgba };
}

function packPixels(rgba: Buffer, width: number, height: number, pf: RfbPixelFormat): Buffer {
  const bytesPerPixel = Math.max(1, pf.bitsPerPixel >>> 3);
  const out = Buffer.alloc(width * height * bytesPerPixel);
  const count = width * height;
  for (let i = 0; i < count; i += 1) {
    const r = Math.round(((rgba[i * 4] ?? 0) * pf.redMax) / 255);
    const g = Math.round(((rgba[i * 4 + 1] ?? 0) * pf.greenMax) / 255);
    const b = Math.round(((rgba[i * 4 + 2] ?? 0) * pf.blueMax) / 255);
    const pixel = ((r << pf.redShift) | (g << pf.greenShift) | (b << pf.blueShift)) >>> 0;
    const dst = i * bytesPerPixel;
    if (bytesPerPixel === 4) {
      if (pf.bigEndian) out.writeUInt32BE(pixel, dst);
      else out.writeUInt32LE(pixel, dst);
    } else if (bytesPerPixel === 2) {
      if (pf.bigEndian) out.writeUInt16BE(pixel & 0xffff, dst);
      else out.writeUInt16LE(pixel & 0xffff, dst);
    } else {
      out[dst] = pixel & 0xff;
    }
  }
  return out;
}

function keysymToCuaKey(keysym: number): { kind: 'key' | 'char'; value: string } | null {
  if (keysym >= 0x20 && keysym <= 0x7e) {
    return { kind: 'char', value: String.fromCharCode(keysym) };
  }
  const map: Record<number, string> = {
    65288: 'backspace',
    65289: 'tab',
    65293: 'return',
    65307: 'escape',
    65535: 'delete',
    65361: 'left',
    65362: 'up',
    65363: 'right',
    65364: 'down',
    65360: 'home',
    65367: 'end',
    65365: 'pageup',
    65366: 'pagedown',
  };
  const named = map[keysym];
  return named !== undefined ? { kind: 'key', value: named } : null;
}

function buildServerInit(width: number, height: number, name: string): Buffer {
  const nameBytes = Buffer.from(name, 'utf8');
  const buf = Buffer.alloc(24 + nameBytes.length);
  buf.writeUInt16BE(width, 0);
  buf.writeUInt16BE(height, 2);
  buf.writeUInt8(DEFAULT_PIXEL_FORMAT.bitsPerPixel, 4);
  buf.writeUInt8(DEFAULT_PIXEL_FORMAT.depth, 5);
  buf.writeUInt8(DEFAULT_PIXEL_FORMAT.bigEndian ? 1 : 0, 6);
  buf.writeUInt8(DEFAULT_PIXEL_FORMAT.trueColor ? 1 : 0, 7);
  buf.writeUInt16BE(DEFAULT_PIXEL_FORMAT.redMax, 8);
  buf.writeUInt16BE(DEFAULT_PIXEL_FORMAT.greenMax, 10);
  buf.writeUInt16BE(DEFAULT_PIXEL_FORMAT.blueMax, 12);
  buf.writeUInt8(DEFAULT_PIXEL_FORMAT.redShift, 14);
  buf.writeUInt8(DEFAULT_PIXEL_FORMAT.greenShift, 15);
  buf.writeUInt8(DEFAULT_PIXEL_FORMAT.blueShift, 16);
  buf.writeUInt32BE(nameBytes.length, 20);
  nameBytes.copy(buf, 24);
  return buf;
}

function buildFramebufferUpdate(
  width: number,
  height: number,
  encoding: number,
  payload: Buffer,
): Buffer {
  const header = Buffer.alloc(16);
  header.writeUInt8(0, 0); // message-type = FramebufferUpdate
  header.writeUInt8(0, 1); // padding
  header.writeUInt16BE(1, 2); // number-of-rectangles = 1
  header.writeUInt16BE(0, 4); // x
  header.writeUInt16BE(0, 6); // y
  header.writeUInt16BE(width, 8);
  header.writeUInt16BE(height, 10);
  header.writeInt32BE(encoding, 12);
  return Buffer.concat([header, payload]);
}

export async function connectCuaRfbStream(
  options: CuaRfbStreamOptions,
): Promise<ComputerScreenConnection> {
  const initial = await options.captureFrame();
  let fbWidth = initial.width;
  let fbHeight = initial.height;
  let screenWidth = initial.screenWidth ?? initial.width;
  let screenHeight = initial.screenHeight ?? initial.height;
  let latestPng: Buffer | null = initial.png;

  let phase: 'version' | 'security' | 'init' | 'established' | 'closed' = 'version';
  let inbound = Buffer.alloc(0);
  let pixelFormat: RfbPixelFormat = { ...DEFAULT_PIXEL_FORMAT };
  let encodings: number[] = [ENCODING_RAW];
  let updatePending = false;
  let captureInFlight = false;
  let lastButtons = 0;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  const minInterval = options.minFrameIntervalMs ?? 150;

  const stream = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      if (phase === 'closed') {
        callback();
        return;
      }
      const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'binary');
      if (inbound.length + incoming.length > MAX_INBOUND_BYTES) {
        close();
        callback();
        return;
      }
      inbound = Buffer.concat([inbound, incoming]);
      try {
        pumpInbound();
        callback();
      } catch (err) {
        callback(err instanceof Error ? err : new Error(String(err)));
      }
    },
  });

  const sendFrame = (png: Buffer) => {
    if (phase !== 'established' || stream.destroyed) return;
    if (encodings.includes(ENCODING_TIGHT_PNG) && png.length <= MAX_TIGHT_PNG_BYTES) {
      stream.push(buildFramebufferUpdate(fbWidth, fbHeight, ENCODING_TIGHT_PNG, tightPngBody(png)));
      return;
    }
    const decoded = decodePngRgba(png);
    const rawPixels = packPixels(decoded.rgba, decoded.width, decoded.height, pixelFormat);
    if (encodings.includes(ENCODING_ZLIB)) {
      const compressed = deflateSync(rawPixels);
      const zHeader = Buffer.alloc(4);
      zHeader.writeUInt32BE(compressed.length, 0);
      stream.push(
        buildFramebufferUpdate(
          decoded.width,
          decoded.height,
          ENCODING_ZLIB,
          Buffer.concat([zHeader, compressed]),
        ),
      );
      return;
    }
    stream.push(buildFramebufferUpdate(decoded.width, decoded.height, ENCODING_RAW, rawPixels));
  };

  const deliverFrame = (frame: DesktopCaptureFrame) => {
    if (phase !== 'established' || stream.destroyed) return;
    fbWidth = frame.width;
    fbHeight = frame.height;
    screenWidth = frame.screenWidth ?? frame.width;
    screenHeight = frame.screenHeight ?? frame.height;
    sendFrame(frame.png);
    updatePending = false;
  };

  const scheduleRetry = () => {
    if (!updatePending || phase !== 'established' || captureInFlight || stream.destroyed) return;
    if (pollTimer !== undefined) return;
    fulfillUpdate();
  };

  const fulfillUpdate = () => {
    if (!updatePending || phase !== 'established' || captureInFlight || stream.destroyed) return;
    if (latestPng !== null) {
      const png = latestPng;
      latestPng = null;
      try {
        sendFrame(png);
        updatePending = false;
      } catch {
        scheduleRetry();
      }
      return;
    }
    captureInFlight = true;
    pollTimer = setTimeout(() => {
      pollTimer = undefined;
      void options
        .captureFrame()
        .then((frame) => {
          captureInFlight = false;
          deliverFrame(frame);
        })
        .catch(() => {
          captureInFlight = false;
          scheduleRetry();
        });
    }, minInterval);
    pollTimer.unref?.();
  };

  const handleControlPointer = (buttonMask: number, x: number, y: number) => {
    if (options.kind !== 'control' || options.dispatchInput === undefined) return;
    const pressed = buttonMask & ~lastButtons;
    lastButtons = buttonMask;
    if (pressed === 0) return;
    const mappedX = Math.round((x * screenWidth) / Math.max(1, fbWidth));
    const mappedY = Math.round((y * screenHeight) / Math.max(1, fbHeight));
    const button = (pressed & 4) !== 0 ? 'right' : (pressed & 2) !== 0 ? 'middle' : 'left';
    void options
      .dispatchInput('click', {
        target: { kind: 'desktop', display_id: 'primary' },
        x: mappedX,
        y: mappedY,
        button,
      })
      .catch(() => {});
  };

  const handleControlKey = (down: boolean, keysym: number) => {
    if (options.kind !== 'control' || options.dispatchInput === undefined || !down) return;
    const mapped = keysymToCuaKey(keysym);
    if (mapped === null) return;
    if (mapped.kind === 'char') {
      void options
        .dispatchInput('type_text', {
          target: { kind: 'desktop', display_id: 'primary' },
          text: mapped.value,
        })
        .catch(() => {});
    } else {
      void options
        .dispatchInput('press_key', {
          target: { kind: 'desktop', display_id: 'primary' },
          key: mapped.value,
        })
        .catch(() => {});
    }
  };

  function pumpInbound(): void {
    for (;;) {
      if (phase === 'version') {
        if (inbound.length < 12) return;
        inbound = inbound.subarray(12);
        // Advertise 1 security type: 1 (None)
        stream.push(Buffer.from([1, 1]));
        phase = 'security';
        continue;
      }
      if (phase === 'security') {
        if (inbound.length < 1) return;
        const chosen = inbound.readUInt8(0);
        inbound = inbound.subarray(1);
        const result = Buffer.alloc(4);
        if (chosen !== 1) {
          result.writeUInt32BE(1, 0);
          stream.push(result);
          close();
          return;
        }
        result.writeUInt32BE(0, 0);
        stream.push(result);
        phase = 'init';
        continue;
      }
      if (phase === 'init') {
        if (inbound.length < 1) return;
        inbound = inbound.subarray(1);
        stream.push(buildServerInit(fbWidth, fbHeight, options.name ?? 'Cairn Desktop'));
        phase = 'established';
        continue;
      }
      if (phase !== 'established' || inbound.length < 1) return;
      const msgType = inbound.readUInt8(0);
      if (msgType === 0) {
        // SetPixelFormat (20 bytes)
        if (inbound.length < 20) return;
        const bitsPerPixel = inbound.readUInt8(4);
        if (bitsPerPixel !== 8 && bitsPerPixel !== 16 && bitsPerPixel !== 32) {
          close();
          return;
        }
        pixelFormat = {
          bitsPerPixel,
          depth: inbound.readUInt8(5),
          bigEndian: inbound.readUInt8(6) !== 0,
          trueColor: inbound.readUInt8(7) !== 0,
          redMax: inbound.readUInt16BE(8),
          greenMax: inbound.readUInt16BE(10),
          blueMax: inbound.readUInt16BE(12),
          redShift: inbound.readUInt8(14),
          greenShift: inbound.readUInt8(15),
          blueShift: inbound.readUInt8(16),
        };
        inbound = inbound.subarray(20);
        continue;
      }
      if (msgType === 2) {
        // SetEncodings (4 + 4 * n)
        if (inbound.length < 4) return;
        const count = inbound.readUInt16BE(2);
        const total = 4 + count * 4;
        if (inbound.length < total) return;
        const list: number[] = [];
        for (let i = 0; i < count; i += 1) {
          list.push(inbound.readInt32BE(4 + i * 4));
        }
        encodings = list;
        inbound = inbound.subarray(total);
        continue;
      }
      if (msgType === 3) {
        // FramebufferUpdateRequest (10 bytes)
        if (inbound.length < 10) return;
        const incremental = inbound.readUInt8(1) !== 0;
        inbound = inbound.subarray(10);
        if (!incremental && latestPng === null && !captureInFlight) {
          // Force immediate refresh on non-incremental request
          updatePending = true;
          captureInFlight = true;
          void options
            .captureFrame()
            .then((frame) => {
              captureInFlight = false;
              deliverFrame(frame);
            })
            .catch(() => {
              captureInFlight = false;
              scheduleRetry();
            });
        } else {
          updatePending = true;
          fulfillUpdate();
        }
        continue;
      }
      if (msgType === 4) {
        // KeyEvent (8 bytes)
        if (inbound.length < 8) return;
        const down = inbound.readUInt8(1) !== 0;
        const keysym = inbound.readUInt32BE(4);
        inbound = inbound.subarray(8);
        handleControlKey(down, keysym);
        continue;
      }
      if (msgType === 5) {
        // PointerEvent (6 bytes)
        if (inbound.length < 6) return;
        const mask = inbound.readUInt8(1);
        const x = inbound.readUInt16BE(2);
        const y = inbound.readUInt16BE(4);
        inbound = inbound.subarray(6);
        handleControlPointer(mask, x, y);
        continue;
      }
      if (msgType === 6) {
        // ClientCutText (8 + length)
        if (inbound.length < 8) return;
        const len = inbound.readUInt32BE(4);
        if (len > MAX_INBOUND_BYTES) {
          close();
          return;
        }
        if (inbound.length < 8 + len) return;
        inbound = inbound.subarray(8 + len);
        continue;
      }
      // Unknown client message: close cleanly rather than desync framing
      close();
      return;
    }
  }

  const close = () => {
    if (phase === 'closed') return;
    phase = 'closed';
    options.signal.removeEventListener('abort', close);
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
    if (!stream.destroyed) stream.destroy();
  };

  options.signal.addEventListener('abort', close, { once: true });
  stream.push(RFB_BANNER);
  return { stream, close };
}
