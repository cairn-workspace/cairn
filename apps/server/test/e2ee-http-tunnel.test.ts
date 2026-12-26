import {
  generateStaticKeypair,
  NoiseHttpTunnelClient,
  NoiseHttpTunnelServer,
  NoiseNKInitiator,
  NoiseNKResponder,
} from '@cairn/shared/node';
import { describe, expect, test } from 'vitest';
import { bootServer } from './helpers.js';

describe('apps/server real Hono API over Noise_NK encrypted HTTP tunnel (#7225)', () => {
  test('serves /api/bootstrap?mode=skeleton, 304 ETag, and POST /api/projects through encrypted frames', async () => {
    const s = bootServer();
    const responderKeys = generateStaticKeypair();
    const initiator = new NoiseNKInitiator(responderKeys.publicKey);
    const responder = new NoiseNKResponder(responderKeys);
    responder.readMessage1(initiator.writeMessage1());
    initiator.readMessage2(responder.writeMessage2());

    const wireFrames: Uint8Array[] = [];
    let client!: NoiseHttpTunnelClient;
    const server = new NoiseHttpTunnelServer(
      responder.split(),
      (frame) => {
        wireFrames.push(frame);
        client.onFrame(frame);
      },
      async (req) => Promise.resolve(s.app.fetch(req)),
    );
    client = new NoiseHttpTunnelClient(initiator.split(), (frame) => {
      wireFrames.push(frame);
      server.onFrame(frame);
    });

    const createRes = await client.fetch('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Encrypted-Relay-Project' }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; name: string };
    expect(created.name).toBe('Encrypted-Relay-Project');

    const bootRes = await client.fetch('/api/bootstrap?mode=skeleton');
    expect(bootRes.status).toBe(200);
    const etag = bootRes.headers.get('etag');
    expect(etag).toBeTruthy();
    const boot = (await bootRes.json()) as { projects: Array<{ id: string; name: string }> };
    expect(boot.projects.some((p) => p.id === created.id)).toBe(true);

    const notModifiedRes = await client.fetch('/api/bootstrap?mode=skeleton', {
      headers: { 'if-none-match': etag ?? '' },
    });
    expect(notModifiedRes.status).toBe(304);

    const allWireText = wireFrames.map((f) => Buffer.from(f).toString('utf8')).join('\n');
    expect(allWireText).not.toContain('Encrypted-Relay-Project');
  });
});
