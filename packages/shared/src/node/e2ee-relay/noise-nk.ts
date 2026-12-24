import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
} from 'node:crypto';

export const NOISE_PROTOCOL_NAME = 'Noise_NK_25519_ChaChaPoly_SHA256';
export const NOISE_FRAME_VERSION = 1;
export const MAX_FRAME_CHUNK_BYTES = 65_535;
export const MAX_REASSEMBLED_MESSAGE_BYTES = 16 * 1024 * 1024;

const X25519_KEY_BYTES = 32;
const AEAD_TAG_BYTES = 16;
const FRAME_HEADER_BYTES = 14; // ver(1) + flags(1) + counter(8) + chunkIdx(2) + chunkTotal(2)
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

export interface NoiseKeypair {
  readonly publicKey: Uint8Array;
  readonly privateKey: Uint8Array;
}

export class NoiseReplayError extends Error {
  readonly counter: bigint;
  readonly lastAccepted: bigint;
  constructor(counter: bigint, lastAccepted: bigint) {
    super(`Noise replay/out-of-order frame rejected: counter=${counter} <= last=${lastAccepted}`);
    this.name = 'NoiseReplayError';
    this.counter = counter;
    this.lastAccepted = lastAccepted;
  }
}

export function generateStaticKeypair(): NoiseKeypair {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer;
  return {
    publicKey: new Uint8Array(spki.subarray(spki.length - X25519_KEY_BYTES)),
    privateKey: new Uint8Array(pkcs8.subarray(pkcs8.length - X25519_KEY_BYTES)),
  };
}

function dh25519(privBytes: Uint8Array, pubBytes: Uint8Array): Uint8Array {
  if (privBytes.length !== X25519_KEY_BYTES || pubBytes.length !== X25519_KEY_BYTES) {
    throw new Error('Invalid X25519 key length');
  }
  const privKey = createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, Buffer.from(privBytes)]),
    format: 'der',
    type: 'pkcs8',
  });
  const pubKey = createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(pubBytes)]),
    format: 'der',
    type: 'spki',
  });
  return new Uint8Array(diffieHellman({ privateKey: privKey, publicKey: pubKey }));
}

function sha256(data: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(data).digest());
}

function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  return new Uint8Array(createHmac('sha256', key).update(data).digest());
}

function hkdf2(chainingKey: Uint8Array, inputKeyMaterial: Uint8Array): [Uint8Array, Uint8Array] {
  const tempKey = hmacSha256(chainingKey, inputKeyMaterial);
  const out1 = hmacSha256(tempKey, new Uint8Array([0x01]));
  const out2Input = new Uint8Array(out1.length + 1);
  out2Input.set(out1, 0);
  out2Input[out1.length] = 0x02;
  const out2 = hmacSha256(tempKey, out2Input);
  return [out1, out2];
}

function buildNoiseNonce(counter: bigint): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64LE(counter, 4);
  return nonce;
}

function aeadEncrypt(
  key: Uint8Array,
  counter: bigint,
  aad: Uint8Array,
  plaintext: Uint8Array,
): Uint8Array {
  const cipher = createCipheriv('chacha20-poly1305', key, buildNoiseNonce(counter), {
    authTagLength: AEAD_TAG_BYTES,
  });
  if (aad.length > 0) cipher.setAAD(aad);
  const ct = cipher.update(plaintext);
  const fin = cipher.final();
  const tag = cipher.getAuthTag();
  return new Uint8Array(Buffer.concat([ct, fin, tag]));
}

function aeadDecrypt(
  key: Uint8Array,
  counter: bigint,
  aad: Uint8Array,
  ciphertextWithTag: Uint8Array,
): Uint8Array {
  if (ciphertextWithTag.length < AEAD_TAG_BYTES) {
    throw new Error('Noise ciphertext too short');
  }
  const body = ciphertextWithTag.subarray(0, ciphertextWithTag.length - AEAD_TAG_BYTES);
  const tag = ciphertextWithTag.subarray(ciphertextWithTag.length - AEAD_TAG_BYTES);
  const decipher = createDecipheriv('chacha20-poly1305', key, buildNoiseNonce(counter), {
    authTagLength: AEAD_TAG_BYTES,
  });
  if (aad.length > 0) decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const pt = decipher.update(body);
  const fin = decipher.final();
  return new Uint8Array(Buffer.concat([pt, fin]));
}

class SymmetricState {
  private ck: Uint8Array;
  private h: Uint8Array;
  private k: Uint8Array | null = null;
  private n = 0n;

  constructor(protocolName: string) {
    const raw = new TextEncoder().encode(protocolName);
    this.h = raw.length <= 32 ? Object.assign(new Uint8Array(32), raw) : sha256(raw);
    this.ck = new Uint8Array(this.h);
  }

  mixHash(data: Uint8Array): void {
    const combined = new Uint8Array(this.h.length + data.length);
    combined.set(this.h, 0);
    combined.set(data, this.h.length);
    this.h = sha256(combined);
  }

  mixKey(ikm: Uint8Array): void {
    const [ck, k] = hkdf2(this.ck, ikm);
    this.ck = ck;
    this.k = k;
    this.n = 0n;
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const out = this.k
      ? aeadEncrypt(this.k, this.n++, this.h, plaintext)
      : new Uint8Array(plaintext);
    this.mixHash(out);
    return out;
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    const out = this.k
      ? aeadDecrypt(this.k, this.n++, this.h, ciphertext)
      : new Uint8Array(ciphertext);
    this.mixHash(ciphertext);
    return out;
  }

  split(): [Uint8Array, Uint8Array] {
    return hkdf2(this.ck, new Uint8Array(0));
  }
}

export class NoiseTransportSession {
  private readonly sendKey: Uint8Array;
  private readonly recvKey: Uint8Array;
  private sendCounter = 0n;
  private lastAcceptedRecvCounter = -1n;
  private readonly chunkSize: number;
  private pendingChunks: Uint8Array[] = [];
  private pendingTotal = 0;
  private pendingBytes = 0;

  constructor(sendKey: Uint8Array, recvKey: Uint8Array, chunkSize = MAX_FRAME_CHUNK_BYTES) {
    this.sendKey = sendKey;
    this.recvKey = recvKey;
    this.chunkSize = Math.max(1, Math.min(chunkSize, MAX_FRAME_CHUNK_BYTES));
  }

  encryptMessage(plaintext: Uint8Array): Uint8Array[] {
    const chunkTotal = Math.max(1, Math.ceil(plaintext.length / this.chunkSize));
    if (chunkTotal > 0xffff) {
      throw new Error('Noise message exceeds maximum chunk count');
    }
    const frames: Uint8Array[] = [];
    for (let idx = 0; idx < chunkTotal; idx += 1) {
      const start = idx * this.chunkSize;
      const chunk = plaintext.subarray(start, Math.min(plaintext.length, start + this.chunkSize));
      const counter = this.sendCounter;
      this.sendCounter += 1n;
      const header = Buffer.alloc(FRAME_HEADER_BYTES);
      header.writeUInt8(NOISE_FRAME_VERSION, 0);
      header.writeUInt8(0, 1);
      header.writeBigUInt64BE(counter, 2);
      header.writeUInt16BE(idx, 10);
      header.writeUInt16BE(chunkTotal, 12);
      const ct = aeadEncrypt(this.sendKey, counter, header, chunk);
      frames.push(new Uint8Array(Buffer.concat([header, ct])));
    }
    return frames;
  }

  decryptFrame(frame: Uint8Array): Uint8Array | null {
    if (frame.length < FRAME_HEADER_BYTES + AEAD_TAG_BYTES) {
      throw new Error('Noise frame too short');
    }
    const buf = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
    const version = buf.readUInt8(0);
    if (version !== NOISE_FRAME_VERSION) {
      throw new Error(`Unsupported Noise frame version: ${version}`);
    }
    const counter = buf.readBigUInt64BE(2);
    if (counter <= this.lastAcceptedRecvCounter) {
      throw new NoiseReplayError(counter, this.lastAcceptedRecvCounter);
    }
    const chunkIndex = buf.readUInt16BE(10);
    const chunkTotal = buf.readUInt16BE(12);
    if (chunkTotal === 0 || chunkIndex >= chunkTotal) {
      throw new Error(`Invalid Noise chunk header: ${chunkIndex}/${chunkTotal}`);
    }
    const header = frame.subarray(0, FRAME_HEADER_BYTES);
    const body = frame.subarray(FRAME_HEADER_BYTES);
    const plaintext = aeadDecrypt(this.recvKey, counter, header, body);
    // Advance anti-replay state ONLY after AEAD verification succeeds
    this.lastAcceptedRecvCounter = counter;

    if (chunkTotal === 1) {
      this.resetReassembly();
      return plaintext;
    }
    if (chunkIndex === 0) {
      this.pendingChunks = [plaintext];
      this.pendingTotal = chunkTotal;
      this.pendingBytes = plaintext.length;
      return null;
    }
    if (chunkTotal !== this.pendingTotal || chunkIndex !== this.pendingChunks.length) {
      this.resetReassembly();
      throw new Error(
        `Out-of-sequence Noise chunk: expected ${this.pendingChunks.length}/${this.pendingTotal}, got ${chunkIndex}/${chunkTotal}`,
      );
    }
    this.pendingBytes += plaintext.length;
    if (this.pendingBytes > MAX_REASSEMBLED_MESSAGE_BYTES) {
      this.resetReassembly();
      throw new Error('Reassembled Noise message exceeds size limit');
    }
    this.pendingChunks.push(plaintext);
    if (this.pendingChunks.length < this.pendingTotal) {
      return null;
    }
    const merged = new Uint8Array(this.pendingBytes);
    let offset = 0;
    for (const part of this.pendingChunks) {
      merged.set(part, offset);
      offset += part.length;
    }
    this.resetReassembly();
    return merged;
  }

  private resetReassembly(): void {
    this.pendingChunks = [];
    this.pendingTotal = 0;
    this.pendingBytes = 0;
  }
}

export class NoiseNKInitiator {
  private readonly ss: SymmetricState;
  private readonly responderStaticPub: Uint8Array;
  private ephemeral: NoiseKeypair | null = null;
  private step: 0 | 1 | 2 = 0;

  constructor(responderStaticPublicKey: Uint8Array, prologue: Uint8Array = new Uint8Array(0)) {
    if (responderStaticPublicKey.length !== X25519_KEY_BYTES) {
      throw new Error('Invalid responder static public key length');
    }
    this.responderStaticPub = new Uint8Array(responderStaticPublicKey);
    this.ss = new SymmetricState(NOISE_PROTOCOL_NAME);
    this.ss.mixHash(prologue);
    this.ss.mixHash(this.responderStaticPub);
  }

  writeMessage1(payload: Uint8Array = new Uint8Array(0)): Uint8Array {
    if (this.step !== 0) throw new Error('Noise_NK message 1 already written');
    this.ephemeral = generateStaticKeypair();
    this.ss.mixHash(this.ephemeral.publicKey);
    this.ss.mixKey(dh25519(this.ephemeral.privateKey, this.responderStaticPub));
    const encrypted = this.ss.encryptAndHash(payload);
    this.step = 1;
    const out = new Uint8Array(X25519_KEY_BYTES + encrypted.length);
    out.set(this.ephemeral.publicKey, 0);
    out.set(encrypted, X25519_KEY_BYTES);
    return out;
  }

  readMessage2(message: Uint8Array): Uint8Array {
    if (this.step !== 1 || !this.ephemeral) throw new Error('Noise_NK not expecting message 2');
    if (message.length < X25519_KEY_BYTES + AEAD_TAG_BYTES) {
      throw new Error('Noise_NK message 2 too short');
    }
    const re = message.subarray(0, X25519_KEY_BYTES);
    const rest = message.subarray(X25519_KEY_BYTES);
    this.ss.mixHash(re);
    this.ss.mixKey(dh25519(this.ephemeral.privateKey, re));
    const payload = this.ss.decryptAndHash(rest);
    this.step = 2;
    return payload;
  }

  split(chunkSize = MAX_FRAME_CHUNK_BYTES): NoiseTransportSession {
    if (this.step !== 2) throw new Error('Noise_NK handshake incomplete');
    const [sendKey, recvKey] = this.ss.split();
    return new NoiseTransportSession(sendKey, recvKey, chunkSize);
  }
}

export class NoiseNKResponder {
  private readonly ss: SymmetricState;
  private readonly staticKeypair: NoiseKeypair;
  private remoteEphemeral: Uint8Array | null = null;
  private step: 0 | 1 | 2 = 0;

  constructor(staticKeypair: NoiseKeypair, prologue: Uint8Array = new Uint8Array(0)) {
    if (staticKeypair.publicKey.length !== X25519_KEY_BYTES) {
      throw new Error('Invalid static public key length');
    }
    this.staticKeypair = staticKeypair;
    this.ss = new SymmetricState(NOISE_PROTOCOL_NAME);
    this.ss.mixHash(prologue);
    this.ss.mixHash(staticKeypair.publicKey);
  }

  readMessage1(message: Uint8Array): Uint8Array {
    if (this.step !== 0) throw new Error('Noise_NK message 1 already read');
    if (message.length < X25519_KEY_BYTES + AEAD_TAG_BYTES) {
      throw new Error('Noise_NK message 1 too short');
    }
    const re = message.subarray(0, X25519_KEY_BYTES);
    const rest = message.subarray(X25519_KEY_BYTES);
    this.ss.mixHash(re);
    this.ss.mixKey(dh25519(this.staticKeypair.privateKey, re));
    const payload = this.ss.decryptAndHash(rest);
    this.remoteEphemeral = new Uint8Array(re);
    this.step = 1;
    return payload;
  }

  writeMessage2(payload: Uint8Array = new Uint8Array(0)): Uint8Array {
    if (this.step !== 1 || !this.remoteEphemeral)
      throw new Error('Noise_NK not ready for message 2');
    const ephemeral = generateStaticKeypair();
    this.ss.mixHash(ephemeral.publicKey);
    this.ss.mixKey(dh25519(ephemeral.privateKey, this.remoteEphemeral));
    const encrypted = this.ss.encryptAndHash(payload);
    this.step = 2;
    const out = new Uint8Array(X25519_KEY_BYTES + encrypted.length);
    out.set(ephemeral.publicKey, 0);
    out.set(encrypted, X25519_KEY_BYTES);
    return out;
  }

  split(chunkSize = MAX_FRAME_CHUNK_BYTES): NoiseTransportSession {
    if (this.step !== 2) throw new Error('Noise_NK handshake incomplete');
    const [recvKey, sendKey] = this.ss.split();
    return new NoiseTransportSession(sendKey, recvKey, chunkSize);
  }
}
