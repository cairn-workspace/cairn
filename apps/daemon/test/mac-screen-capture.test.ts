import { decodeScreenVideoFrame } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import {
  classifyAnnexBNalUnit,
  extractAnnexBNalUnits,
  frameH264AccessUnit,
  negotiateMacScreenCapture,
} from '../src/desktop/mac-screen-capture.js';

describe('mac-screen-capture H.264 Annex-B framing (#6638)', () => {
  it('splits Annex-B NAL units (3-byte and 4-byte start codes) and detects SPS/PPS/IDR', () => {
    const stream = new Uint8Array([
      0x00,
      0x00,
      0x00,
      0x01,
      0x67,
      0x42,
      0x00,
      0x1f, // SPS (nalType 7)
      0x00,
      0x00,
      0x01,
      0x68,
      0xce,
      0x38,
      0x80, // PPS (nalType 8, 3-byte start code)
      0x00,
      0x00,
      0x00,
      0x01,
      0x65,
      0x88,
      0x84,
      0x21, // IDR (nalType 5)
    ]);
    const nals = extractAnnexBNalUnits(stream);
    expect(nals).toHaveLength(3);
    expect(nals.map((n) => classifyAnnexBNalUnit(n))).toEqual(['sps', 'pps', 'idr']);

    const framed = frameH264AccessUnit({
      accessUnit: stream,
      displayId: 1,
      width: 1920,
      height: 1080,
      timestampUs: 42_000n,
      displayChanged: true,
    });
    const decoded = decodeScreenVideoFrame(framed);
    expect(decoded.keyframe).toBe(true);
    expect(decoded.config).toBe(true);
    expect(decoded.displayChanged).toBe(true);
    expect(decoded.width).toBe(1920);
    expect(decoded.height).toBe(1080);
  });

  it('marks non-IDR slices as delta frames without config flag', () => {
    const slice = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x01]);
    const framed = frameH264AccessUnit({
      accessUnit: slice,
      displayId: 0,
      width: 1440,
      height: 900,
      timestampUs: 58_000n,
    });
    const decoded = decodeScreenVideoFrame(framed);
    expect(decoded.keyframe).toBe(false);
    expect(decoded.config).toBe(false);
    expect(decoded.displayChanged).toBe(false);
  });

  it('negotiates native H.264 on macOS with ScreenCaptureKit + WebCodecs and falls back to VNC otherwise', () => {
    expect(
      negotiateMacScreenCapture({
        platform: 'darwin',
        screencapturekitAvailable: true,
        screenRecordingGranted: true,
        viewerSupportsWebCodecs: true,
      }),
    ).toEqual({
      pictureBackend: 'screencapturekit',
      inputBackend: 'vnc',
      codec: 'h264',
    });

    const fallback = negotiateMacScreenCapture({
      platform: 'darwin',
      screencapturekitAvailable: false,
      screenRecordingGranted: true,
      viewerSupportsWebCodecs: true,
    });
    expect(fallback.pictureBackend).toBe('vnc');
    expect(fallback.inputBackend).toBe('vnc');
    expect(fallback.fallbackReason).toBe('screencapturekit_unavailable');
  });
});
