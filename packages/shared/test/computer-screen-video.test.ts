import { describe, expect, it } from 'vitest';
import {
  decodeScreenVideoFrame,
  encodeScreenVideoFrame,
  isScreenVideoFrame,
  SCREEN_VIDEO_FRAME_MAGIC,
  SCREEN_VIDEO_FRAME_VERSION,
  selectScreenStreamMode,
} from '../src/protocol/computer-screen-video.js';

describe('computer-screen-video H.264 wire protocol (#6638)', () => {
  it('encodes and decodes H.264 keyframes with displayId, dimensions, and microsecond timestamps', () => {
    const payload = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84]);
    const encoded = encodeScreenVideoFrame({
      keyframe: true,
      config: true,
      displayChanged: false,
      displayId: 2,
      width: 2560,
      height: 1440,
      timestampUs: 123_456_789n,
      payload,
    });
    expect(isScreenVideoFrame(encoded)).toBe(true);
    expect(isScreenVideoFrame(new TextEncoder().encode('RFB 003.008\n'))).toBe(false);

    const decoded = decodeScreenVideoFrame(encoded);
    expect(decoded.version).toBe(SCREEN_VIDEO_FRAME_VERSION);
    expect(decoded.keyframe).toBe(true);
    expect(decoded.config).toBe(true);
    expect(decoded.displayChanged).toBe(false);
    expect(decoded.displayId).toBe(2);
    expect(decoded.width).toBe(2560);
    expect(decoded.height).toBe(1440);
    expect(decoded.timestampUs).toBe(123_456_789n);
    expect(Array.from(decoded.payload)).toEqual(Array.from(payload));
  });

  it('rejects bad magic, truncated frames, and length mismatches', () => {
    expect(SCREEN_VIDEO_FRAME_MAGIC).toBe('CSH2');
    expect(() => decodeScreenVideoFrame(new Uint8Array([1, 2, 3]))).toThrow();
    const valid = encodeScreenVideoFrame({
      keyframe: false,
      config: false,
      displayChanged: true,
      displayId: 0,
      width: 1920,
      height: 1080,
      timestampUs: 1000n,
      payload: new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x41]),
    });
    expect(() => decodeScreenVideoFrame(valid.subarray(0, valid.length - 1))).toThrow();
  });

  it('selects ScreenCaptureKit H.264 when supported and falls back cleanly to VNC otherwise', () => {
    expect(
      selectScreenStreamMode({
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

    const noPerm = selectScreenStreamMode({
      platform: 'darwin',
      screencapturekitAvailable: true,
      screenRecordingGranted: false,
      viewerSupportsWebCodecs: true,
    });
    expect(noPerm.pictureBackend).toBe('vnc');
    expect(noPerm.codec).toBe('rfb');
    expect(noPerm.fallbackReason).toBe('screen_recording_permission_missing');

    const noWebCodecs = selectScreenStreamMode({
      platform: 'darwin',
      screencapturekitAvailable: true,
      screenRecordingGranted: true,
      viewerSupportsWebCodecs: false,
    });
    expect(noWebCodecs.pictureBackend).toBe('vnc');
    expect(noWebCodecs.fallbackReason).toBe('viewer_webcodecs_unavailable');

    const linux = selectScreenStreamMode({
      platform: 'linux',
      screencapturekitAvailable: false,
      screenRecordingGranted: true,
      viewerSupportsWebCodecs: true,
    });
    expect(linux.pictureBackend).toBe('vnc');
    expect(linux.fallbackReason).toBe('platform_unsupported');
  });
});
