import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { connect as netConnect, type Socket } from 'node:net';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import type { ComputerScreenConnection } from '../browser/agent-browser-stream.js';
import { loadLocalVncPassword } from './mac-vnc-credentials.js';

export const MAC_SCREEN_SHARING_HOST = '127.0.0.1';
export const MAC_SCREEN_SHARING_PORT = 5900;
const RFB_VERSION_38 = Buffer.from('RFB 003.008\n', 'ascii');
const HANDSHAKE_TIMEOUT_MS = 8_000;
export const SECURITY_TYPE_NONE = 1;
export const SECURITY_TYPE_VNC_AUTH = 2;
export const SECURITY_TYPE_ARD = 30;

const IP = [
  58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6, 64,
  56, 48, 40, 32, 24, 16, 8, 57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3, 61, 53,
  45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7,
] as const;

const FP = [
  40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31, 38, 6, 46, 14, 54, 22, 62, 30, 37,
  5, 45, 13, 53, 21, 61, 29, 36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27, 34, 2,
  42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25,
] as const;

const E_TABLE = [
  32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17, 16, 17, 18, 19,
  20, 21, 20, 21, 22, 23, 24, 25, 24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1,
] as const;

const P_TABLE = [
  16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19, 13,
  30, 6, 22, 11, 4, 25,
] as const;

const PC1 = [
  57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60,
  52, 44, 36, 63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21,
  13, 5, 28, 20, 12, 4,
] as const;

const PC2 = [
  14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2, 41, 52,
  31, 37, 47, 55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32,
] as const;

const SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1] as const;

const S_BOXES = [
  [
    14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11,
    9, 5, 3, 8, 4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5,
    11, 3, 14, 10, 0, 6, 13,
  ],
  [
    15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10,
    6, 9, 11, 5, 0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15, 4, 2,
    11, 6, 7, 12, 0, 5, 14, 9,
  ],
  [
    10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12,
    11, 15, 1, 13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4,
    15, 14, 3, 11, 5, 2, 12,
  ],
  [
    7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1,
    10, 14, 9, 10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10, 1, 13, 8, 9,
    4, 5, 11, 12, 7, 2, 14,
  ],
  [
    2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10,
    3, 9, 8, 6, 4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6,
    15, 0, 9, 10, 4, 5, 3,
  ],
  [
    12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14,
    0, 11, 3, 8, 9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5, 15, 10,
    11, 14, 1, 7, 6, 0, 8, 13,
  ],
  [
    4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12,
    2, 15, 8, 6, 1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9,
    5, 0, 15, 14, 2, 3, 12,
  ],
  [
    13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11,
    0, 14, 9, 2, 7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10, 8, 13,
    15, 12, 9, 0, 3, 5, 6, 11,
  ],
] as const;

function permuteBits(value: bigint, width: number, table: readonly number[]): bigint {
  let out = 0n;
  for (let i = 0; i < table.length; i += 1) {
    const bitPos = BigInt(width - (table[i] ?? 1));
    const bit = (value >> bitPos) & 1n;
    out = (out << 1n) | bit;
  }
  return out;
}

function rotateLeft28(value: bigint, shift: number): bigint {
  const s = BigInt(shift);
  return ((value << s) | (value >> (28n - s))) & 0x0fffffffn;
}

export function desEncryptBlock(block: Buffer, key: Buffer): Buffer {
  const key64 = key.readBigUInt64BE(0);
  const key56 = permuteBits(key64, 64, PC1);
  let c = (key56 >> 28n) & 0x0fffffffn;
  let d = key56 & 0x0fffffffn;

  const subkeys: bigint[] = [];
  for (let round = 0; round < 16; round += 1) {
    const shift = SHIFTS[round] ?? 1;
    c = rotateLeft28(c, shift);
    d = rotateLeft28(d, shift);
    subkeys.push(permuteBits((c << 28n) | d, 56, PC2));
  }

  const input64 = block.readBigUInt64BE(0);
  const permuted = permuteBits(input64, 64, IP);
  let left = (permuted >> 32n) & 0xffffffffn;
  let right = permuted & 0xffffffffn;

  for (let round = 0; round < 16; round += 1) {
    const expanded = permuteBits(right, 32, E_TABLE);
    const xored = expanded ^ (subkeys[round] ?? 0n);
    let sOut = 0n;
    for (let box = 0; box < 8; box += 1) {
      const chunk = Number((xored >> BigInt((7 - box) * 6)) & 0x3fn);
      const row = ((chunk & 0x20) >> 4) | (chunk & 0x01);
      const col = (chunk >> 1) & 0x0f;
      const val = S_BOXES[box]?.[row * 16 + col] ?? 0;
      sOut = (sOut << 4n) | BigInt(val);
    }
    const fOut = permuteBits(sOut, 32, P_TABLE);
    const nextRight = left ^ fOut;
    left = right;
    right = nextRight;
  }

  const preOutput = (right << 32n) | left;
  const final64 = permuteBits(preOutput, 64, FP);
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(final64, 0);
  return out;
}

function reverseByteBits(byte: number): number {
  let b = byte & 0xff;
  let r = 0;
  for (let i = 0; i < 8; i += 1) {
    r = (r << 1) | (b & 1);
    b >>= 1;
  }
  return r;
}

export function encryptVncChallenge(challenge: Buffer, password: string): Buffer {
  const key = Buffer.alloc(8);
  const pwBytes = Buffer.from(password, 'utf8');
  for (let i = 0; i < 8; i += 1) {
    key[i] = reverseByteBits(i < pwBytes.length ? (pwBytes[i] ?? 0) : 0);
  }
  return Buffer.concat([
    desEncryptBlock(challenge.subarray(0, 8), key),
    desEncryptBlock(challenge.subarray(8, 16), key),
  ]);
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) result = (result * b) % mod;
    e >>= 1n;
    b = (b * b) % mod;
  }
  return result;
}

function bigintToFixedBuffer(value: bigint, length: number): Buffer {
  const hex = value.toString(16).padStart(length * 2, '0');
  return Buffer.from(hex.slice(-length * 2), 'hex');
}

function encryptArdCredentials(
  username: string,
  password: string,
  generator: number,
  keyLength: number,
  prime: Buffer,
  serverPub: Buffer,
): Buffer {
  const p = BigInt(`0x${prime.toString('hex')}`);
  const g = BigInt(generator);
  const srvPub = BigInt(`0x${serverPub.toString('hex')}`);
  const privBytes = randomBytes(keyLength);
  const priv = BigInt(`0x${privBytes.toString('hex')}`);
  const clientPub = bigintToFixedBuffer(modPow(g, priv, p), keyLength);
  const shared = bigintToFixedBuffer(modPow(srvPub, priv, p), keyLength);
  const aesKey = createHash('md5').update(shared).digest();

  const plain = Buffer.alloc(128, 0);
  const userBuf = Buffer.from(username, 'utf8').subarray(0, 63);
  const passBuf = Buffer.from(password, 'utf8').subarray(0, 63);
  userBuf.copy(plain, 0);
  passBuf.copy(plain, 64);

  const cipher = createCipheriv('aes-128-ecb', aesKey, null);
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([encrypted, clientPub]);
}

class SocketReader {
  private buffer = Buffer.alloc(0);
  private ended = false;
  private failure: Error | null = null;
  private aborted: Error | null = null;
  private waiter: {
    need: number;
    resolve: (buf: Buffer) => void;
    reject: (err: Error) => void;
  } | null = null;
  private readonly onData: (chunk: Buffer) => void;
  private readonly onClose: () => void;
  private readonly onError: (err: Error) => void;

  constructor(private readonly socket: Socket) {
    this.onData = (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.flush();
    };
    this.onClose = () => {
      this.ended = true;
      this.flush();
    };
    this.onError = (err: Error) => {
      this.failure = err;
      this.flush();
    };
    socket.on('data', this.onData);
    socket.on('close', this.onClose);
    socket.on('error', this.onError);
  }

  abort(err: Error): void {
    if (this.aborted === null) {
      this.aborted = err;
    }
    this.flush();
  }

  readExact(count: number, timeoutMs = HANDSHAKE_TIMEOUT_MS): Promise<Buffer> {
    if (this.aborted !== null) return Promise.reject(this.aborted);
    if (this.buffer.length >= count) {
      const out = this.buffer.subarray(0, count);
      this.buffer = this.buffer.subarray(count);
      return Promise.resolve(out);
    }
    if (this.failure !== null) return Promise.reject(this.failure);
    if (this.ended) return Promise.reject(new Error('VNC server closed during handshake'));
    return new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter !== null) {
          this.waiter = null;
          reject(new Error('VNC handshake timed out'));
        }
      }, timeoutMs);
      timer.unref?.();
      this.waiter = {
        need: count,
        resolve: (buf) => {
          clearTimeout(timer);
          resolve(buf);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
    });
  }

  detach(): Buffer {
    this.socket.off('data', this.onData);
    this.socket.off('close', this.onClose);
    this.socket.off('error', this.onError);
    if (this.waiter !== null) {
      const { reject } = this.waiter;
      this.waiter = null;
      reject(this.aborted ?? new Error('VNC reader detached'));
    }
    const leftover = this.buffer;
    this.buffer = Buffer.alloc(0);
    return leftover;
  }

  private flush(): void {
    if (this.waiter === null) return;
    if (this.aborted !== null) {
      const { reject } = this.waiter;
      this.waiter = null;
      reject(this.aborted);
      return;
    }
    if (this.buffer.length >= this.waiter.need) {
      const { need, resolve } = this.waiter;
      this.waiter = null;
      const out = this.buffer.subarray(0, need);
      this.buffer = this.buffer.subarray(need);
      resolve(out);
      return;
    }
    if (this.failure !== null) {
      const { reject } = this.waiter;
      this.waiter = null;
      reject(this.failure);
      return;
    }
    if (this.ended) {
      const { reject } = this.waiter;
      this.waiter = null;
      reject(new Error('VNC server closed during handshake'));
    }
  }
}

export async function resolveLocalVncPassword(options: {
  readonly explicitPassword?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cairnHome?: string;
}): Promise<string | undefined> {
  if (options.explicitPassword !== undefined && options.explicitPassword !== '') {
    return options.explicitPassword;
  }
  const envPw = options.env?.CAIRN_MAC_VNC_PASSWORD;
  if (envPw !== undefined && envPw !== '') {
    return envPw;
  }
  const encrypted = await loadLocalVncPassword({
    ...(options.cairnHome !== undefined ? { cairnHome: options.cairnHome } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  });
  if (encrypted !== undefined && encrypted !== '') {
    return encrypted;
  }
  const candidates = [
    ...(options.cairnHome ? [join(options.cairnHome, 'vnc-password')] : []),
    ...(options.env?.HOME ? [join(options.env.HOME, '.cairn-runner', 'vnc-password')] : []),
  ];
  for (const file of candidates) {
    try {
      const text = (await readFile(file, 'utf8')).trim();
      if (text !== '') return text;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[mac-vnc-stream] vnc-password read failed:', file, error);
      }
    }
  }
  return undefined;
}

async function readSecurityFailureReason(reader: SocketReader): Promise<string> {
  try {
    const lenBuf = await reader.readExact(4, 1_500);
    const len = lenBuf.readUInt32BE(0);
    if (len > 0 && len < 1024) {
      const msgBuf = await reader.readExact(len, 1_500);
      return msgBuf.toString('utf8');
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw err;
    }
  }
  return 'VNC authentication rejected';
}

export function selectMacVncSecurityType(
  types: readonly number[],
  credentials: { readonly ardUsername?: string; readonly password?: string },
): number | null {
  if (types.includes(SECURITY_TYPE_NONE)) {
    return SECURITY_TYPE_NONE;
  }
  const hasPassword = credentials.password !== undefined && credentials.password !== '';
  const hasArdUser = credentials.ardUsername !== undefined && credentials.ardUsername !== '';
  if (types.includes(SECURITY_TYPE_ARD) && hasArdUser && hasPassword) {
    return SECURITY_TYPE_ARD;
  }
  if (types.includes(SECURITY_TYPE_VNC_AUTH)) {
    return SECURITY_TYPE_VNC_AUTH;
  }
  return null;
}

export interface MacVncStreamOptions {
  readonly host?: string;
  readonly port?: number;
  readonly password?: string;
  readonly ardUsername?: string;
  readonly signal: AbortSignal;
  readonly openSocket?: (port: number, host: string) => Socket;
}

function createMacVncAbortError(signal: AbortSignal): Error {
  const err = new Error('macOS Screen Sharing connection aborted');
  err.name = 'AbortError';
  if (signal.reason !== undefined) {
    err.cause = signal.reason;
  }
  return err;
}

export async function connectMacVncStream(
  options: MacVncStreamOptions,
): Promise<ComputerScreenConnection> {
  if (options.signal.aborted) {
    throw createMacVncAbortError(options.signal);
  }
  const host = options.host ?? MAC_SCREEN_SHARING_HOST;
  const port = options.port ?? MAC_SCREEN_SHARING_PORT;
  const socket = options.openSocket ? options.openSocket(port, host) : netConnect(port, host);
  const reader = new SocketReader(socket);

  let rejectConnect: ((err: Error) => void) | null = null;
  const onHandshakeAbort = () => {
    const abortErr = createMacVncAbortError(options.signal);
    if (rejectConnect !== null) {
      const reject = rejectConnect;
      rejectConnect = null;
      reject(abortErr);
    }
    reader.abort(abortErr);
    socket.destroy();
  };
  options.signal.addEventListener('abort', onHandshakeAbort, { once: true });

  try {
    await new Promise<void>((resolve, reject) => {
      if (options.signal.aborted) {
        reject(createMacVncAbortError(options.signal));
        return;
      }
      const onConnect = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(new Error(`macOS Screen Sharing (${host}:${port}) unavailable: ${err.message}`));
      };
      const onClose = () => {
        cleanup();
        reject(new Error(`macOS Screen Sharing (${host}:${port}) closed before connecting`));
      };
      const cleanup = () => {
        rejectConnect = null;
        socket.off('connect', onConnect);
        socket.off('error', onError);
        socket.off('close', onClose);
      };
      rejectConnect = (err) => {
        cleanup();
        reject(err);
      };
      socket.once('connect', onConnect);
      socket.once('error', onError);
      socket.once('close', onClose);
    });

    await reader.readExact(12);
    socket.write(RFB_VERSION_38);

    const countBuf = await reader.readExact(1);
    const count = countBuf[0] ?? 0;
    if (count === 0) {
      const reason = await readSecurityFailureReason(reader);
      if (options.signal.aborted) {
        throw createMacVncAbortError(options.signal);
      }
      throw new Error(`macOS Screen Sharing refused connection: ${reason}`);
    }
    const typesBuf = await reader.readExact(count);
    const types = [...typesBuf];
    const selectedType = selectMacVncSecurityType(types, options);

    if (selectedType === SECURITY_TYPE_NONE) {
      socket.write(Buffer.from([SECURITY_TYPE_NONE]));
    } else if (selectedType === SECURITY_TYPE_ARD && options.ardUsername && options.password) {
      socket.write(Buffer.from([SECURITY_TYPE_ARD]));
      const header = await reader.readExact(4);
      const generator = header.readUInt16BE(0);
      const keyLength = header.readUInt16BE(2);
      const prime = await reader.readExact(keyLength);
      const serverPub = await reader.readExact(keyLength);
      const payload = encryptArdCredentials(
        options.ardUsername,
        options.password,
        generator,
        keyLength,
        prime,
        serverPub,
      );
      socket.write(payload);
    } else if (selectedType === SECURITY_TYPE_VNC_AUTH) {
      if (options.password === undefined || options.password === '') {
        throw new Error(
          'macOS Screen Sharing requires a local VNC password (set ~/.cairn-runner/vnc-password or CAIRN_MAC_VNC_PASSWORD)',
        );
      }
      socket.write(Buffer.from([SECURITY_TYPE_VNC_AUTH]));
      const challenge = await reader.readExact(16);
      const response = encryptVncChallenge(challenge, options.password);
      socket.write(response);
    } else {
      throw new Error(
        `macOS Screen Sharing offered security types [${types.join(', ')}] without usable local VNC password auth`,
      );
    }

    const resultBuf = await reader.readExact(4);
    if (resultBuf.readUInt32BE(0) !== 0) {
      const reason = await readSecurityFailureReason(reader);
      if (options.signal.aborted) {
        throw createMacVncAbortError(options.signal);
      }
      throw new Error(`macOS Screen Sharing authentication failed: ${reason}`);
    }
    if (options.signal.aborted) {
      throw createMacVncAbortError(options.signal);
    }
  } catch (err) {
    options.signal.removeEventListener('abort', onHandshakeAbort);
    reader.detach();
    socket.on('error', () => {});
    socket.destroy();
    throw err;
  }

  const upstreamLeftover = reader.detach();
  options.signal.removeEventListener('abort', onHandshakeAbort);
  if (options.signal.aborted) {
    socket.on('error', () => {});
    socket.destroy();
    throw createMacVncAbortError(options.signal);
  }
  let clientStage: 'version' | 'security' | 'piped' = 'version';
  let clientPending = Buffer.alloc(0);

  const bridge = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      if (clientStage === 'piped') {
        socket.write(chunk, callback);
        return;
      }
      clientPending = Buffer.concat([clientPending, chunk]);
      for (;;) {
        if (clientStage === 'version') {
          if (clientPending.length < 12) break;
          clientPending = clientPending.subarray(12);
          clientStage = 'security';
          bridge.push(Buffer.from([1, SECURITY_TYPE_NONE]));
        } else if (clientStage === 'security') {
          if (clientPending.length < 1) break;
          clientPending = clientPending.subarray(1);
          clientStage = 'piped';
          bridge.push(Buffer.from([0, 0, 0, 0]));
          if (upstreamLeftover.length > 0) {
            bridge.push(upstreamLeftover);
          }
          socket.on('data', onUpstreamData);
          if (clientPending.length > 0) {
            const rest = clientPending;
            clientPending = Buffer.alloc(0);
            socket.write(rest, callback);
            return;
          }
          break;
        }
      }
      callback();
    },
    final(callback) {
      socket.end();
      callback();
    },
    destroy(err, callback) {
      detachAbort();
      socket.destroy();
      callback(err);
    },
  });

  const onUpstreamData = (chunk: Buffer) => {
    bridge.push(chunk);
  };
  const detachAbort = () => {
    options.signal.removeEventListener('abort', onAbort);
  };
  const onAbort = () => {
    detachAbort();
    socket.destroy();
    bridge.destroy();
  };
  options.signal.addEventListener('abort', onAbort, { once: true });

  socket.on('close', () => {
    detachAbort();
    bridge.push(null);
  });
  socket.on('error', (err) => {
    detachAbort();
    bridge.destroy(err);
  });
  bridge.once('close', detachAbort);
  bridge.once('end', detachAbort);

  bridge.push(RFB_VERSION_38);

  return {
    stream: bridge,
    close: () => {
      detachAbort();
      socket.destroy();
      bridge.destroy();
    },
  };
}
