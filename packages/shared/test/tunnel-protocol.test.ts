import { describe, expect, it } from 'vitest';
import {
  decodeTunnelFrame,
  encodeTunnelFrame,
  type TunnelFrame,
  tunnelFrameSchema,
} from '../src/protocol/e2ee-relay/tunnel-protocol.js';

describe('protocol/e2ee-relay/tunnel-protocol', () => {
  it('round-trips all tunnel frame variants via encodeTunnelFrame and decodeTunnelFrame', () => {
    const frames: TunnelFrame[] = [
      {
        type: 'http_req_start',
        streamId: 's1',
        method: 'POST',
        path: '/api/v1/ping',
        headers: { accept: 'application/json' },
        hasBody: true,
      },
      { type: 'http_req_chunk', streamId: 's1', dataB64: 'aGVsbG8=', done: true },
      { type: 'http_res_start', streamId: 's1', status: 200, headers: { 'x-ok': '1' } },
      { type: 'http_res_chunk', streamId: 's1', dataB64: '', done: true },
      { type: 'stream_cancel', streamId: 's1', reason: 'client abort' },
      { type: 'stream_error', streamId: 's1', code: 'E_UPSTREAM', message: 'timeout' },
      { type: 'tunnel_control', action: 'rehandshake_required', reason: 'epoch rotated' },
      { type: 'tunnel_control', action: 'revoked' },
    ];

    for (const frame of frames) {
      expect(decodeTunnelFrame(encodeTunnelFrame(frame))).toEqual(frame);
    }
  });

  it('rejects unknown fields, out-of-range status, invalid control action, and malformed bytes', () => {
    expect(
      tunnelFrameSchema.safeParse({
        type: 'http_res_start',
        streamId: 's1',
        status: 99,
        headers: {},
      }).success,
    ).toBe(false);
    expect(
      tunnelFrameSchema.safeParse({
        type: 'http_res_start',
        streamId: 's1',
        status: 600,
        headers: {},
      }).success,
    ).toBe(false);
    expect(
      tunnelFrameSchema.safeParse({
        type: 'tunnel_control',
        action: 'revoked',
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      tunnelFrameSchema.safeParse({
        type: 'tunnel_control',
        action: 'unknown_action',
      }).success,
    ).toBe(false);
    expect(
      tunnelFrameSchema.safeParse({
        type: 'stream_cancel',
        streamId: '',
      }).success,
    ).toBe(false);
    expect(() => decodeTunnelFrame(new TextEncoder().encode('{not-json'))).toThrow();
  });
});
