import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_UPDATE_MIRROR_BASE_URL,
  fetchSignedManifestWithFallback,
  resolveUpdateMirrorSources,
  runDualSourceUpdateCheck,
  UpdateSignatureError,
  verifyEd25519ManifestSignature,
} from '../../apps/nsh/src/lib/update-mirror.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const GH_PREVIEW =
  'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/latest.json';
const GH_CANARY =
  'https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/latest.json';
const R2_PREVIEW = 'https://dl.cairne.org/nsh-preview/latest.json';
const R2_CANARY = 'https://dl.cairne.org/nsh-canary/latest.json';

function makeEd25519TestPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
  return {
    publicKeyBase64: spkiDer.subarray(spkiDer.length - 32).toString('base64'),
    signText: (text) => sign(null, Buffer.from(text, 'utf8'), privateKey).toString('base64'),
  };
}

const okResp = (body) =>
  new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });

test('resolveUpdateMirrorSources orders R2 mirror before GitHub Releases for preview and canary', () => {
  assert.deepEqual(resolveUpdateMirrorSources(GH_PREVIEW), [
    `${DEFAULT_UPDATE_MIRROR_BASE_URL}/nsh-preview/latest.json`,
    GH_PREVIEW,
  ]);
  assert.deepEqual(
    resolveUpdateMirrorSources(GH_CANARY, { mirrorBaseUrl: 'https://dl.cairne.org/' }),
    [R2_CANARY, GH_CANARY],
  );
  assert.deepEqual(
    resolveUpdateMirrorSources(R2_PREVIEW, {
      githubFallbackBaseUrl: 'https://github.com/cairn-workspace/cairn/releases/download',
    }),
    [R2_PREVIEW, GH_PREVIEW],
  );
});

test('primary mirror succeeds with valid Ed25519 signature without querying fallback', async () => {
  const { publicKeyBase64, signText } = makeEd25519TestPair();
  const raw = JSON.stringify({ version: '0.2.0', notes: '### Fixes\n- Faster updates' });
  const sig = signText(raw);
  const visited = [];
  const res = await fetchSignedManifestWithFallback({
    sources: [R2_PREVIEW, GH_PREVIEW],
    publicKey: publicKeyBase64,
    timeoutMs: 2_000,
    fetchImpl: async (url) => {
      const target = String(url);
      visited.push(target);
      if (target === R2_PREVIEW) return okResp(raw);
      if (target === `${R2_PREVIEW}.sig`) return okResp(sig);
      throw new Error(`unexpected fallback request: ${target}`);
    },
  });
  assert.equal(res.source, R2_PREVIEW);
  assert.equal(res.manifest.version, '0.2.0');
  assert.equal(res.attempts.length, 1);
  assert.equal(res.attempts[0].ok, true);
  assert.deepEqual(visited, [R2_PREVIEW, `${R2_PREVIEW}.sig`]);
});

test('Ed25519 signature verification rejects tampered manifests and wrong keys', async () => {
  const keyA = makeEd25519TestPair();
  const keyB = makeEd25519TestPair();
  const raw = JSON.stringify({ version: '0.2.0', notes: 'authentic' });
  const tampered = JSON.stringify({ version: '0.2.0', notes: 'tampered' });
  const sig = keyA.signText(raw);

  assert.equal(await verifyEd25519ManifestSignature(raw, sig, keyA.publicKeyBase64), true);
  assert.equal(await verifyEd25519ManifestSignature(tampered, sig, keyA.publicKeyBase64), false);
  assert.equal(await verifyEd25519ManifestSignature(raw, sig, keyB.publicKeyBase64), false);

  await assert.rejects(
    () =>
      fetchSignedManifestWithFallback({
        sources: [R2_PREVIEW],
        publicKey: keyA.publicKeyBase64,
        timeoutMs: 2_000,
        fetchImpl: async (url) => okResp(String(url).endsWith('.sig') ? sig : tampered),
      }),
    (err) => err instanceof UpdateSignatureError,
  );
});

test('falls back automatically to GitHub Releases when primary mirror is unreachable or times out', async () => {
  const { publicKeyBase64, signText } = makeEd25519TestPair();
  const raw = JSON.stringify({ version: '0.2.1', notes: 'fallback ok' });
  const sig = signText(raw);

  const netRes = await fetchSignedManifestWithFallback({
    sources: [R2_PREVIEW, GH_PREVIEW],
    publicKey: publicKeyBase64,
    timeoutMs: 1_000,
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.startsWith('https://dl.cairne.org/')) throw new Error('ECONNREFUSED');
      return okResp(target.endsWith('.sig') ? sig : raw);
    },
  });
  assert.equal(netRes.source, GH_PREVIEW);
  assert.equal(netRes.manifest.version, '0.2.1');
  assert.equal(netRes.attempts[0].ok, false);
  assert.equal(netRes.attempts[1].ok, true);

  const timeoutRes = await fetchSignedManifestWithFallback({
    sources: [R2_PREVIEW, GH_PREVIEW],
    publicKey: publicKeyBase64,
    timeoutMs: 30,
    fetchImpl: async (url, init) => {
      const target = String(url);
      if (target.startsWith('https://dl.cairne.org/')) {
        return await new Promise((_, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('timed out', 'AbortError')),
            {
              once: true,
            },
          );
        });
      }
      return okResp(target.endsWith('.sig') ? sig : raw);
    },
  });
  assert.equal(timeoutRes.source, GH_PREVIEW);
  assert.equal(timeoutRes.attempts[0].timedOut, true);
  assert.equal(timeoutRes.attempts[1].ok, true);
});

test('runDualSourceUpdateCheck fails over on timeout and returns first healthy source', async () => {
  const checked = [];
  const res = await runDualSourceUpdateCheck({
    sources: [R2_PREVIEW, GH_PREVIEW],
    timeoutMs: 25,
    checkSource: async (source, signal) => {
      checked.push(source);
      if (source.startsWith('https://dl.cairne.org/')) {
        return await new Promise((_, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(new DOMException('timed out', 'AbortError')),
            { once: true },
          );
        });
      }
      return { version: '0.2.2', canInstall: true };
    },
  });
  assert.deepEqual(checked, [R2_PREVIEW, GH_PREVIEW]);
  assert.equal(res.source, GH_PREVIEW);
  assert.equal(res.result?.version, '0.2.2');
});

test('release workflows mirror Ed25519-signed manifests and artifacts to Cloudflare R2', () => {
  for (const rel of ['.github/workflows/nsh-build.yml', '.github/workflows/nsh-canary.yml']) {
    const workflow = readFileSync(join(ROOT, rel), 'utf8');
    assert.match(workflow, /Mirror signed release assets to Cloudflare R2/);
    assert.match(workflow, /CLOUDFLARE_R2_ENDPOINT/);
    assert.match(workflow, /CLOUDFLARE_R2_BUCKET/);
    assert.match(workflow, /dl\.cairne\.org/);
    assert.match(workflow, /dist\/nsh-manifest-r2/);
  }
});
