import { describe, expect, it } from 'vitest';
import { mediaKindOf } from '../src/board/file-pane.js';

// The server streams these files with a video or audio media type (packages/shared/src/media-types.ts); a reply that
// names one opens it in the media lightbox, never the file panel.
describe('a file a reply names', () => {
  it.each([
    ['clip.mp4', 'video'],
    ['clip.m4v', 'video'],
    ['clip.ogv', 'video'],
    ['clip.mkv', 'video'],
    ['take.flac', 'audio'],
    ['take.mp3', 'audio'],
    ['notes.txt', null],
  ])('%s opens as %s', (name, kind) => {
    expect(mediaKindOf({ name, key: `workspace:m-1:/repo/out/${name}` })).toBe(kind);
  });
});
