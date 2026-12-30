export interface BundledCaptureHandshakeConfig {
  handshakeDir: string;
  phase: "before" | "after" | "single";
  shotDir: string;
  stepHoldMs: number;
  nativeRequired: boolean;
}

export const CAPTURE_HANDSHAKE_CONFIG: BundledCaptureHandshakeConfig | null = null;
