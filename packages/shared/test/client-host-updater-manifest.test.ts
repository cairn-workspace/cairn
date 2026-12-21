import { describe, expect, test } from 'vitest';
import {
  DEFAULT_NSH_CODESIGN_METADATA,
  DEFAULT_NSH_TRIAL_ROLLBACK_POLICY,
  nshUpdaterManifestSchema,
  parseNshUpdaterManifest,
  resolveNshUpdaterFeedUrls,
  selectNshUpdateArtifact,
} from '../src/client-host/updater-manifest.js';

const VALID_SHA = 'a'.repeat(64);
const VALID_DELTA_SHA = 'b'.repeat(64);
const VALID_SIG = {
  algorithm: 'ed25519' as const,
  keyId: 'cairn-nsh-preview-2026',
  value: 'dGVzdC1zaWduYXR1cmUtYnl0ZXMtZm9yLXNjaGVtYS12YWxpZGF0aW9u',
};

function makeManifest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1 as const,
    channel: 'preview' as const,
    version: '0.2.0',
    publishedAt: '2026-12-21T08:00:00.000Z',
    notes: 'Preview release',
    codesign: DEFAULT_NSH_CODESIGN_METADATA,
    trialRollback: DEFAULT_NSH_TRIAL_ROLLBACK_POLICY,
    allowDowngrade: false,
    platforms: {
      'darwin-arm64': {
        full: {
          format: 'nshpkg' as const,
          filename: 'cairn-0.2.0-darwin-arm64.nshpkg',
          url: 'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/cairn-0.2.0-darwin-arm64.nshpkg',
          sizeBytes: 1024,
          sha256: VALID_SHA,
          signature: VALID_SIG,
          minShellVersion: '0.1.0',
        },
        deltas: [
          {
            format: 'nsh-delta' as const,
            fromVersion: '0.1.9',
            filename: 'cairn-0.1.9-to-0.2.0-darwin-arm64.nshdelta',
            url: 'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/cairn-0.1.9-to-0.2.0-darwin-arm64.nshdelta',
            sizeBytes: 256,
            sha256: VALID_DELTA_SHA,
            signature: VALID_SIG,
          },
        ],
      },
    },
    ...overrides,
  };
}

describe('nsh updater manifest schema and selection', () => {
  test('accepts valid .nshpkg and delta manifest with ad-hoc codesign metadata', () => {
    const parsed = parseNshUpdaterManifest(makeManifest());
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.codesign).toEqual({
      mode: 'ad-hoc-only',
      notarized: false,
      requiresDeveloperId: false,
    });
    expect(parsed.data.trialRollback.enabled).toBe(true);
  });

  test('rejects missing signature, malformed sha256, non-nshpkg filename, and Apple notarization requirement', () => {
    const missingSig = makeManifest({
      platforms: {
        'darwin-arm64': {
          full: {
            format: 'nshpkg',
            filename: 'cairn-0.2.0-darwin-arm64.nshpkg',
            url: 'https://example.com/cairn.nshpkg',
            sizeBytes: 1024,
            sha256: VALID_SHA,
          },
          deltas: [],
        },
      },
    });
    expect(nshUpdaterManifestSchema.safeParse(missingSig).success).toBe(false);

    const badSha = makeManifest({
      platforms: {
        'darwin-arm64': {
          full: {
            format: 'nshpkg',
            filename: 'cairn-0.2.0-darwin-arm64.nshpkg',
            url: 'https://example.com/cairn.nshpkg',
            sizeBytes: 1024,
            sha256: 'not-a-sha',
            signature: VALID_SIG,
          },
          deltas: [],
        },
      },
    });
    expect(nshUpdaterManifestSchema.safeParse(badSha).success).toBe(false);

    const badExt = makeManifest({
      platforms: {
        'darwin-arm64': {
          full: {
            format: 'nshpkg',
            filename: 'cairn-0.2.0-darwin-arm64.zip',
            url: 'https://example.com/cairn.zip',
            sizeBytes: 1024,
            sha256: VALID_SHA,
            signature: VALID_SIG,
          },
          deltas: [],
        },
      },
    });
    expect(nshUpdaterManifestSchema.safeParse(badExt).success).toBe(false);

    const notarized = makeManifest({
      codesign: {
        mode: 'developer-id',
        notarized: true,
        requiresDeveloperId: true,
      },
    });
    expect(nshUpdaterManifestSchema.safeParse(notarized).success).toBe(false);
  });

  test('selects matching delta when upgrading from fromVersion and falls back to full nshpkg otherwise', () => {
    const manifest = nshUpdaterManifestSchema.parse(makeManifest());
    const deltaChoice = selectNshUpdateArtifact(manifest, 'darwin-arm64', '0.1.9');
    expect(deltaChoice.ok).toBe(true);
    if (deltaChoice.ok) {
      expect(deltaChoice.kind).toBe('delta');
      expect(deltaChoice.isDowngrade).toBe(false);
      expect(deltaChoice.artifact.filename).toBe('cairn-0.1.9-to-0.2.0-darwin-arm64.nshdelta');
    }

    const fullChoice = selectNshUpdateArtifact(manifest, 'darwin-arm64', '0.1.0');
    expect(fullChoice.ok).toBe(true);
    if (fullChoice.ok) {
      expect(fullChoice.kind).toBe('full');
      expect(fullChoice.artifact.filename).toBe('cairn-0.2.0-darwin-arm64.nshpkg');
    }

    expect(selectNshUpdateArtifact(manifest, 'darwin-arm64', '0.2.0')).toEqual({
      ok: false,
      reason: 'up-to-date',
    });
  });

  test('rejects downgrade unless allowDowngrade flag is explicitly true', () => {
    const manifest = nshUpdaterManifestSchema.parse(makeManifest());
    expect(selectNshUpdateArtifact(manifest, 'darwin-arm64', '0.3.0')).toEqual({
      ok: false,
      reason: 'downgrade-rejected',
    });

    const forced = selectNshUpdateArtifact(manifest, 'darwin-arm64', '0.3.0', {
      allowDowngrade: true,
    });
    expect(forced.ok).toBe(true);
    if (forced.ok) {
      expect(forced.kind).toBe('full');
      expect(forced.isDowngrade).toBe(true);
    }
  });

  test('resolves per-platform feed URL first with channel fallback and respects env override', () => {
    expect(
      resolveNshUpdaterFeedUrls({
        channel: 'preview',
        platform: 'darwin-arm64',
      }),
    ).toEqual([
      'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/nsh-latest-preview-darwin-arm64.json',
      'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/nsh-latest-preview.json',
    ]);

    expect(
      resolveNshUpdaterFeedUrls({
        channel: 'preview',
        platform: 'darwin-arm64',
        envOverride: 'http://127.0.0.1:9999/custom.json',
      }),
    ).toEqual(['http://127.0.0.1:9999/custom.json']);
  });
});
