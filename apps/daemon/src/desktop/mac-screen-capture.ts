import {
  encodeScreenVideoFrame,
  type ScreenStreamCapabilities,
  type ScreenStreamModeSelection,
  selectScreenStreamMode,
} from '@cairn/shared';

export type AnnexBNalKind = 'sps' | 'pps' | 'idr' | 'non_idr' | 'sei' | 'aud' | 'other';

export interface FrameH264AccessUnitInput {
  accessUnit: Uint8Array;
  displayId: number;
  width: number;
  height: number;
  timestampUs: bigint;
  displayChanged?: boolean;
}

/**
 * Splits an H.264 Annex-B byte stream into raw NAL unit slices (excluding the
 * 3-byte `00 00 01` or 4-byte `00 00 00 01` start codes).
 */
export function extractAnnexBNalUnits(stream: Uint8Array): Uint8Array[] {
  const units: Uint8Array[] = [];
  const len = stream.byteLength;
  let i = 0;
  let unitStart = -1;

  while (i < len) {
    let startCodeLen = 0;
    if (
      i + 3 < len &&
      stream[i] === 0 &&
      stream[i + 1] === 0 &&
      stream[i + 2] === 0 &&
      stream[i + 3] === 1
    ) {
      startCodeLen = 4;
    } else if (i + 2 < len && stream[i] === 0 && stream[i + 1] === 0 && stream[i + 2] === 1) {
      startCodeLen = 3;
    }

    if (startCodeLen > 0) {
      if (unitStart !== -1 && i > unitStart) {
        units.push(stream.subarray(unitStart, i));
      }
      i += startCodeLen;
      unitStart = i;
      continue;
    }
    i += 1;
  }

  if (unitStart !== -1 && unitStart < len) {
    units.push(stream.subarray(unitStart, len));
  }

  return units;
}

/**
 * Classifies a single H.264 NAL unit by its 5-bit `nal_unit_type` header.
 */
export function classifyAnnexBNalUnit(nalUnit: Uint8Array): AnnexBNalKind {
  if (nalUnit.byteLength === 0) return 'other';
  const nalType = (nalUnit[0] ?? 0) & 0x1f;
  switch (nalType) {
    case 1:
      return 'non_idr';
    case 5:
      return 'idr';
    case 6:
      return 'sei';
    case 7:
      return 'sps';
    case 8:
      return 'pps';
    case 9:
      return 'aud';
    default:
      return 'other';
  }
}

/**
 * Wraps an H.264 Annex-B access unit produced by ScreenCaptureKit + VideoToolbox
 * into a Cairn `CSH2` wire frame with inferred keyframe/config flags.
 */
export function frameH264AccessUnit(input: FrameH264AccessUnitInput): Uint8Array {
  const nals = extractAnnexBNalUnits(input.accessUnit);
  let hasIdr = false;
  let hasSps = false;
  let hasPps = false;

  for (const nal of nals) {
    const kind = classifyAnnexBNalUnit(nal);
    if (kind === 'idr') hasIdr = true;
    else if (kind === 'sps') hasSps = true;
    else if (kind === 'pps') hasPps = true;
  }

  return encodeScreenVideoFrame({
    keyframe: hasIdr,
    config: hasSps || hasPps,
    displayChanged: input.displayChanged ?? false,
    displayId: input.displayId,
    width: input.width,
    height: input.height,
    timestampUs: input.timestampUs,
    payload: input.accessUnit,
  });
}

/**
 * Negotiates whether this runner should serve live-view picture frames via
 * ScreenCaptureKit + VideoToolbox H.264 or fall back to macOS Screen Sharing (VNC).
 */
export function negotiateMacScreenCapture(
  caps: Omit<ScreenStreamCapabilities, 'platform'> & { platform?: string },
): ScreenStreamModeSelection {
  return selectScreenStreamMode({
    platform: caps.platform ?? process.platform,
    screencapturekitAvailable: caps.screencapturekitAvailable,
    screenRecordingGranted: caps.screenRecordingGranted,
    viewerSupportsWebCodecs: caps.viewerSupportsWebCodecs,
  });
}
