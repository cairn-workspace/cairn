import { createDecipheriv, createHash } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import { connectDesktopScreen } from '../src/machine/desktop/desktop-stream-transport.js';
import {
  connectMacVncStream,
  desEncryptBlock,
  encryptVncChallenge,
  MAC_SCREEN_SHARING_HOST,
  MAC_SCREEN_SHARING_PORT,
} from '../src/machine/desktop/mac-vnc-stream.js';

const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function startFakeMacVncServer(options: {
  securityTypes: number[];
  expectedPassword?: string;
  onPostAuthBytes?: (chunk: Buffer, socket: Socket) => void;
}): Promise<{ port: number; receivedAuth: Buffer[]; postAuthChunks: Buffer[] }> {
  const receivedAuth: Buffer[] = [];
  const postAuthChunks: Buffer[] = [];
  const challenge = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');

  const server = createServer((socket) => {
    let stage: 'version' | 'secChoice' | 'vncResp' | 'normal' = 'version';
    let pending = Buffer.alloc(0);
    socket.write(Buffer.from('RFB 003.889\n', 'ascii'));

    socket.on('data', (chunk) => {
      if (stage === 'normal') {
        postAuthChunks.push(Buffer.from(chunk));
        options.onPostAuthBytes?.(Buffer.from(chunk), socket);
        return;
      }
      pending = Buffer.concat([pending, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      for (;;) {
        if (stage === 'version') {
          if (pending.length < 12) return;
          pending = pending.subarray(12);
          stage = 'secChoice';
          socket.write(Buffer.from([options.securityTypes.length, ...options.securityTypes]));
        } else if (stage === 'secChoice') {
          if (pending.length < 1) return;
          const chosen = pending[0];
          pending = pending.subarray(1);
          if (chosen === 1) {
            stage = 'normal';
            socket.write(Buffer.from([0, 0, 0, 0]));
            if (pending.length > 0) {
              const rest = pending;
              pending = Buffer.alloc(0);
              postAuthChunks.push(rest);
              options.onPostAuthBytes?.(rest, socket);
            }
            return;
          }
          if (chosen === 2) {
            stage = 'vncResp';
            socket.write(challenge);
          } else {
            socket.write(Buffer.from([0, 0, 0, 1]));
            socket.end();
            return;
          }
        } else if (stage === 'vncResp') {
          if (pending.length < 16) return;
          const response = pending.subarray(0, 16);
          pending = pending.subarray(16);
          receivedAuth.push(Buffer.from(response));
          const expected = encryptVncChallenge(challenge, options.expectedPassword ?? '');
          if (response.equals(expected)) {
            stage = 'normal';
            socket.write(Buffer.from([0, 0, 0, 0]));
            if (pending.length > 0) {
              const rest = pending;
              pending = Buffer.alloc(0);
              postAuthChunks.push(rest);
              options.onPostAuthBytes?.(rest, socket);
            }
            return;
          }
          const reason = Buffer.from('Authentication failed');
          const failMsg = Buffer.alloc(8 + reason.length);
          failMsg.writeUInt32BE(1, 0);
          failMsg.writeUInt32BE(reason.length, 4);
          reason.copy(failMsg, 8);
          socket.write(failMsg);
          socket.end();
          return;
        }
      }
    });
  });

  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, MAC_SCREEN_SHARING_HOST, () => resolve()));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('failed to bind fake VNC server');
  }
  return { port: address.port, receivedAuth, postAuthChunks };
}

async function readBytes(stream: NodeJS.ReadableStream, count: number): Promise<Buffer> {
  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const onData = (chunk: Buffer) => {
      chunks.push(Buffer.from(chunk));
      total += chunk.length;
      if (total >= count) {
        cleanup();
        resolve(Buffer.concat(chunks));
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      stream.off('data', onData);
      stream.off('error', onError);
    };
    stream.on('data', onData);
    stream.on('error', onError);
  });
}

describe('s196 macOS Screen Sharing local VNC auth & raw byte piping', () => {
  test('FIPS 46-3 DES block cipher matches standard NIST test vector', () => {
    const key = Buffer.from('133457799bbcdff1', 'hex');
    const plaintext = Buffer.from('0123456789abcdef', 'hex');
    const ciphertext = desEncryptBlock(plaintext, key);
    expect(ciphertext.toString('hex')).toBe('85e813540f0ab405');
  });

  test('defaults to 127.0.0.1:5900', () => {
    expect(MAC_SCREEN_SHARING_HOST).toBe('127.0.0.1');
    expect(MAC_SCREEN_SHARING_PORT).toBe(5900);
  });

  test('completes VNCAuth locally and hands noVNC an already-authenticated RFB 3.8 stream that pipes pointer drag and scroll bytes unmodified', async () => {
    const fake = await startFakeMacVncServer({
      securityTypes: [30, 2],
      expectedPassword: 's196-secret',
      onPostAuthBytes: (chunk, socket) => {
        if (chunk.length === 1 && chunk[0] === 1) {
          socket.write(Buffer.from('SERVER_INIT_OK'));
        }
      },
    });

    const conn = await connectDesktopScreen(
      { kind: 'view', signal: new AbortController().signal },
      {
        platform: 'darwin',
        env: { CAIRN_MAC_VNC_PASSWORD: 's196-secret' },
        cuaBinary: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
        macPermissions: { accessibility: 'granted', screenRecording: 'granted' },
        macVncPort: fake.port,
      },
    );

    const banner = await readBytes(conn.stream, 12);
    expect(banner.toString('ascii')).toBe('RFB 003.008\n');

    conn.stream.write(Buffer.from('RFB 003.008\n', 'ascii'));
    const secOffer = await readBytes(conn.stream, 2);
    expect([...secOffer]).toEqual([1, 1]);

    conn.stream.write(Buffer.from([1]));
    const secResult = await readBytes(conn.stream, 4);
    expect([...secResult]).toEqual([0, 0, 0, 0]);

    expect(fake.receivedAuth).toHaveLength(1);

    conn.stream.write(Buffer.from([1]));
    const serverInitReply = await readBytes(conn.stream, 14);
    expect(serverInitReply.toString('ascii')).toBe('SERVER_INIT_OK');

    const pointerMove = Buffer.from([5, 0, 0, 120, 0, 240]);
    const dragPress = Buffer.from([5, 1, 0, 120, 0, 240]);
    const dragMove = Buffer.from([5, 1, 0, 200, 0, 300]);
    const dragRelease = Buffer.from([5, 0, 0, 200, 0, 300]);
    const scrollDown = Buffer.from([5, 16, 0, 200, 0, 300]);
    const payload = Buffer.concat([pointerMove, dragPress, dragMove, dragRelease, scrollDown]);
    conn.stream.write(payload);

    await new Promise((r) => setTimeout(r, 40));
    const piped = Buffer.concat(fake.postAuthChunks);
    expect(piped.includes(payload)).toBe(true);

    await conn.close();
  });

  test('fails clearly when VNCAuth password is wrong or missing', async () => {
    const fake = await startFakeMacVncServer({
      securityTypes: [2],
      expectedPassword: 'correct-pw',
    });

    await expect(
      connectMacVncStream({
        port: fake.port,
        password: 'wrong-pw',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/Authentication failed|VNC/i);

    await expect(
      connectMacVncStream({
        port: fake.port,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/password/i);
  });

  test('completes Apple ARD (securityType=30) DH+MD5+AES-128-ECB auth locally', async () => {
    const primeVal = 0xd4bcd52406f69b35n;
    const prime = Buffer.from(primeVal.toString(16).padStart(16, '0'), 'hex');
    const serverPriv = 0x123456789abcdef1n;
    const modPowTest = (base: bigint, exp: bigint, mod: bigint) => {
      let res = 1n;
      let b = base % mod;
      let e = exp;
      while (e > 0n) {
        if ((e & 1n) === 1n) res = (res * b) % mod;
        e >>= 1n;
        b = (b * b) % mod;
      }
      return res;
    };
    const serverPubVal = modPowTest(2n, serverPriv, primeVal);
    const serverPub = Buffer.from(serverPubVal.toString(16).padStart(16, '0'), 'hex');
    let decryptedUser = '';
    let decryptedPass = '';

    const server = createServer((socket) => {
      let stage: 'ver' | 'sec' | 'ard' = 'ver';
      let pending = Buffer.alloc(0);
      socket.write('RFB 003.889\n');
      socket.on('data', (chunk) => {
        pending = Buffer.concat([pending, Buffer.from(chunk)]);
        for (;;) {
          if (stage === 'ver') {
            if (pending.length < 12) return;
            pending = pending.subarray(12);
            stage = 'sec';
            socket.write(Buffer.from([1, 30]));
          } else if (stage === 'sec') {
            if (pending.length < 1) return;
            const chosen = pending[0];
            pending = pending.subarray(1);
            if (chosen !== 30) {
              socket.end();
              return;
            }
            stage = 'ard';
            const header = Buffer.alloc(4);
            header.writeUInt16BE(2, 0);
            header.writeUInt16BE(8, 2);
            socket.write(Buffer.concat([header, prime, serverPub]));
          } else {
            if (pending.length < 128 + 8) return;
            const enc = pending.subarray(0, 128);
            const clientPub = pending.subarray(128, 136);
            pending = pending.subarray(136);
            const sharedVal = modPowTest(
              BigInt(`0x${clientPub.toString('hex')}`),
              serverPriv,
              primeVal,
            );
            const shared = Buffer.from(sharedVal.toString(16).padStart(16, '0'), 'hex');
            const aesKey = createHash('md5').update(shared).digest();
            const decipher = createDecipheriv('aes-128-ecb', aesKey, null);
            decipher.setAutoPadding(false);
            const plain = Buffer.concat([decipher.update(enc), decipher.final()]);
            decryptedUser = plain.subarray(0, 64).toString('utf8').replace(/\0+$/, '');
            decryptedPass = plain.subarray(64, 128).toString('utf8').replace(/\0+$/, '');
            socket.write(Buffer.from([0, 0, 0, 0]));
            return;
          }
        }
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, MAC_SCREEN_SHARING_HOST, () => resolve()),
    );
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('bind failed');

    const conn = await connectMacVncStream({
      port: address.port,
      password: 'ard-password',
      ardUsername: 'ian',
      signal: new AbortController().signal,
    });
    expect(decryptedUser).toBe('ian');
    expect(decryptedPass).toBe('ard-password');
    await conn.close();
  });

  test('rejects cleanly when upstream VNC server closes during handshake', async () => {
    const server = createServer((socket) => {
      socket.write('RFB 003.889\n', () => socket.destroy());
    });
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, MAC_SCREEN_SHARING_HOST, () => resolve()),
    );
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('bind failed');

    await expect(
      connectMacVncStream({
        port: address.port,
        password: 'pw',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/closed during handshake/i);
  });
});
