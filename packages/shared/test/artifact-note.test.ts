import { describe, expect, it } from 'vitest';
import {
  artifactNoteAnchorSchema,
  artifactNoteUpdateSchema,
  formatArtifactNoteBundle,
} from '../src/index.js';

describe('artifact-note native anchors and bundle formatting', () => {
  it('accepts native region and line-range anchors and validates bounds', () => {
    const region = artifactNoteAnchorSchema.parse({
      kind: 'region',
      x: 0.1,
      y: 0.2,
      width: 0.4,
      height: 0.3,
    });
    expect(region.kind).toBe('region');

    const lineRange = artifactNoteAnchorSchema.parse({
      kind: 'line-range',
      startLine: 12,
      endLine: 18,
      excerpt: 'const x = 1;',
    });
    expect(lineRange.kind).toBe('line-range');

    expect(
      artifactNoteAnchorSchema.safeParse({
        kind: 'line-range',
        startLine: 20,
        endLine: 10,
      }).success,
    ).toBe(false);

    expect(
      artifactNoteUpdateSchema.parse({
        body: 'Updated feedback text',
        anchor: region,
      }).body,
    ).toBe('Updated feedback text');
  });

  it('formats draft artifact notes into a deterministic submission bundle with tokens', () => {
    const bundle = formatArtifactNoteBundle([
      {
        id: 'n1',
        scopeKey: 'todo-1',
        fileName: 'hero.png',
        versionLabel: 'v2',
        n: 1,
        anchor: { kind: 'region', x: 0.1, y: 0.2, width: 0.5, height: 0.25 },
        body: 'Tighten padding around the CTA',
        token: '![Note 1](attachment:t1/img1.png)',
        route: { kind: 'composer' },
        createdAt: 1000,
        sentAt: null,
        status: 'draft',
      },
      {
        id: 'n2',
        scopeKey: 'todo-1',
        fileName: 'spec.md',
        versionLabel: null,
        n: 2,
        anchor: { kind: 'line-range', startLine: 5, endLine: 8 },
        body: 'Clarify timeout units',
        token: '![Note 2](attachment:t1/img2.png)',
        route: { kind: 'composer' },
        createdAt: 2000,
        sentAt: null,
        status: 'draft',
      },
    ]);

    expect(bundle).toContain('![Note 1](attachment:t1/img1.png)');
    expect(bundle).toContain('![Note 2](attachment:t1/img2.png)');
    expect(bundle).toContain(
      'hero.png (v2) [region 10%,20% 50%x25%]: Tighten padding around the CTA',
    );
    expect(bundle).toContain('spec.md [lines 5-8]: Clarify timeout units');
  });
});
