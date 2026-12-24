import { COMPUTER_SCREEN_MAX_FRAME_BYTES } from './computer-screen.js';

export const SCREEN_VIDEO_FRAME_MAGIC = 'CSH2' as const;
export const SCREEN_VIDEO_FRAME_VERSION = 1 as const;
export const SCREEN_VIDEO_HEADER_BYTES = 24 as const;

const MAGIC_BYTES = [0x43, 0x53, 0x48, 0x32] as const;
const FLAG_KEYFRAME = 0x01;
const FLAG_CONFIG = 0x02;
const FLAG_DISPLAY_CHANGED = 0x04;

export interface ScreenVideoFrameInput {
  keyframe: boolean;
  config: boolean;
  displayChanged: boolean;
  displayId: number;
  width: number;
  height: number;
  timestampUs: bigint;
  payload: Uint8Array;
}

export interface DecodedScreenVideoFrame extends ScreenVideoFrameInput {
  version: number;
}

export type ScreenStreamFallbackReason =
  | 'platform_unsupported'
  | 'screencapturekit_unavailable'
  | 'screen_recording_permission_missing'
  | 'viewer_webcodecs_unavailable'
  | 'windows_capture_unavailable';

export interface ScreenStreamCapabilities {
  platform: string;
  screencapturekitAvailable: boolean;
  screenRecordingGranted: boolean;
  viewerSupportsWebCodecs: boolean;
  dxgiAvailable?: boolean;
  wgcAvailable?: boolean;
  cuaDriverAvailable?: boolean;
}

export interface ScreenStreamModeSelection {
  pictureBackend: 'screencapturekit' | 'dxgi' | 'wgc' | 'vnc';
  inputBackend: 'vnc' | 'cua-driver' | 'send-input';
  codec: 'h264' | 'rfb';
  fallbackReason?: ScreenStreamFallbackReason;
}

export function isScreenVideoFrame(bytes: Uint8Array): boolean {
  if (bytes.byteLength < MAGIC_BYTES.length) return false;
  return (
    bytes[0] === MAGIC_BYTES[0] &&
    bytes[1] === MAGIC_BYTES[1] &&
    bytes[2] === MAGIC_BYTES[2] &&
    bytes[3] === MAGIC_BYTES[3]
  );
}

export function encodeScreenVideoFrame(input: ScreenVideoFrameInput): Uint8Array {
  if (input.payload.byteLength === 0) {
    throw new RangeError('Screen video frame payload must not be empty');
  }
  const totalBytes = SCREEN_VIDEO_HEADER_BYTES + input.payload.byteLength;
  if (totalBytes > COMPUTER_SCREEN_MAX_FRAME_BYTES) {
    throw new RangeError(
      `Screen video frame exceeds max size (${totalBytes} > ${COMPUTER_SCREEN_MAX_FRAME_BYTES})`,
    );
  }
  if (!Number.isInteger(input.displayId) || input.displayId < 0 || input.displayId > 0xffff) {
    throw new RangeError(`Invalid displayId: ${input.displayId}`);
  }
  if (!Number.isInteger(input.width) || input.width <= 0 || input.width > 0xffff) {
    throw new RangeError(`Invalid width: ${input.width}`);
  }
  if (!Number.isInteger(input.height) || input.height <= 0 || input.height > 0xffff) {
    throw new RangeError(`Invalid height: ${input.height}`);
  }
  if (input.timestampUs < 0n) {
    throw new RangeError(`Invalid timestampUs: ${input.timestampUs}`);
  }

  const out = new Uint8Array(totalBytes);
  out[0] = MAGIC_BYTES[0];
  out[1] = MAGIC_BYTES[1];
  out[2] = MAGIC_BYTES[2];
  out[3] = MAGIC_BYTES[3];
  out[4] = SCREEN_VIDEO_FRAME_VERSION;
  out[5] =
    (input.keyframe ? FLAG_KEYFRAME : 0) |
    (input.config ? FLAG_CONFIG : 0) |
    (input.displayChanged ? FLAG_DISPLAY_CHANGED : 0);

  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint16(6, input.displayId, false);
  view.setUint16(8, input.width, false);
  view.setUint16(10, input.height, false);
  view.setBigUint64(12, input.timestampUs, false);
  view.setUint32(20, input.payload.byteLength, false);
  out.set(input.payload, SCREEN_VIDEO_HEADER_BYTES);
  return out;
}

export function decodeScreenVideoFrame(bytes: Uint8Array): DecodedScreenVideoFrame {
  if (bytes.byteLength < SCREEN_VIDEO_HEADER_BYTES) {
    throw new RangeError(
      `Truncated screen video frame header (${bytes.byteLength} < ${SCREEN_VIDEO_HEADER_BYTES})`,
    );
  }
  if (!isScreenVideoFrame(bytes)) {
    throw new Error('Invalid screen video frame magic (expected CSH2)');
  }
  const version = bytes[4] ?? 0;
  if (version !== SCREEN_VIDEO_FRAME_VERSION) {
    throw new Error(`Unsupported screen video frame version: ${version}`);
  }
  const flags = bytes[5] ?? 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const displayId = view.getUint16(6, false);
  const width = view.getUint16(8, false);
  const height = view.getUint16(10, false);
  const timestampUs = view.getBigUint64(12, false);
  const payloadLength = view.getUint32(20, false);

  const expectedLength = SCREEN_VIDEO_HEADER_BYTES + payloadLength;
  if (payloadLength === 0 || bytes.byteLength !== expectedLength) {
    throw new RangeError(
      `Screen video frame length mismatch (actual ${bytes.byteLength}, expected ${expectedLength})`,
    );
  }

  return {
    version,
    keyframe: (flags & FLAG_KEYFRAME) !== 0,
    config: (flags & FLAG_CONFIG) !== 0,
    displayChanged: (flags & FLAG_DISPLAY_CHANGED) !== 0,
    displayId,
    width,
    height,
    timestampUs,
    payload: bytes.subarray(SCREEN_VIDEO_HEADER_BYTES, expectedLength),
  };
}

export function selectScreenStreamMode(caps: ScreenStreamCapabilities): ScreenStreamModeSelection {
  if (caps.platform === 'win32') {
    const inputBackend = caps.cuaDriverAvailable === false ? 'send-input' : 'cua-driver';
    if (!caps.viewerSupportsWebCodecs) {
      return {
        pictureBackend: 'vnc',
        inputBackend,
        codec: 'rfb',
        fallbackReason: 'viewer_webcodecs_unavailable',
      };
    }
    if (caps.dxgiAvailable === true) {
      return { pictureBackend: 'dxgi', inputBackend, codec: 'h264' };
    }
    if (caps.wgcAvailable === true) {
      return { pictureBackend: 'wgc', inputBackend, codec: 'h264' };
    }
    return {
      pictureBackend: 'vnc',
      inputBackend,
      codec: 'rfb',
      fallbackReason: 'windows_capture_unavailable',
    };
  }
  if (caps.platform !== 'darwin') {
    return {
      pictureBackend: 'vnc',
      inputBackend: 'vnc',
      codec: 'rfb',
      fallbackReason: 'platform_unsupported',
    };
  }
  if (!caps.screencapturekitAvailable) {
    return {
      pictureBackend: 'vnc',
      inputBackend: 'vnc',
      codec: 'rfb',
      fallbackReason: 'screencapturekit_unavailable',
    };
  }
  if (!caps.screenRecordingGranted) {
    return {
      pictureBackend: 'vnc',
      inputBackend: 'vnc',
      codec: 'rfb',
      fallbackReason: 'screen_recording_permission_missing',
    };
  }
  if (!caps.viewerSupportsWebCodecs) {
    return {
      pictureBackend: 'vnc',
      inputBackend: 'vnc',
      codec: 'rfb',
      fallbackReason: 'viewer_webcodecs_unavailable',
    };
  }
  return {
    pictureBackend: 'screencapturekit',
    inputBackend: 'vnc',
    codec: 'h264',
  };
}
