import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_SKILL_DESCRIPTION_CHARS, MAX_SKILL_FILE_BYTES, SKILL_ENTRY_FILE } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import {
  assembleCreateBody,
  assertFileBytes,
  collectFromLocalPath,
  decodeUtf8Strict,
} from '../src/integrations/skill-import/types-and-local.js';
import { HttpError } from '../src/lib/errors.js';

describe('skill-import/types-and-local', () => {
  it('decodes strict UTF-8 and rejects binary buffers', () => {
    expect(decodeUtf8Strict(Buffer.from('hello 世界', 'utf8'), 'a.md')).toBe('hello 世界');
    expect(() => decodeUtf8Strict(Buffer.from([0xff, 0xfe, 0x00]), 'bin.dat')).toThrow(HttpError);
  });

  it('enforces MAX_SKILL_FILE_BYTES in assertFileBytes', () => {
    expect(() => assertFileBytes('ok.md', MAX_SKILL_FILE_BYTES)).not.toThrow();
    expect(() => assertFileBytes('big.md', MAX_SKILL_FILE_BYTES + 1)).toThrow(HttpError);
  });

  it('validates SKILL.md presence and frontmatter in assembleCreateBody', () => {
    expect(() => assembleCreateBody([{ path: 'other.md', content: 'x' }], 'src')).toThrow(
      HttpError,
    );
    expect(() =>
      assembleCreateBody(
        [{ path: SKILL_ENTRY_FILE, content: '---\ndescription: ok\n---\nbody' }],
        'src',
      ),
    ).toThrow(HttpError);
    expect(() =>
      assembleCreateBody(
        [{ path: SKILL_ENTRY_FILE, content: '---\nname: demo\n---\nbody' }],
        'src',
      ),
    ).toThrow(HttpError);
    const tooLong = 'a'.repeat(MAX_SKILL_DESCRIPTION_CHARS + 1);
    expect(() =>
      assembleCreateBody(
        [{ path: SKILL_ENTRY_FILE, content: `---\nname: demo\ndescription: ${tooLong}\n---\n` }],
        'src',
      ),
    ).toThrow(HttpError);

    const files = [
      { path: SKILL_ENTRY_FILE, content: '---\nname: demo\ndescription: short desc\n---\n# Hi' },
    ];
    expect(assembleCreateBody(files, 'src')).toEqual({
      name: 'demo',
      description: 'short desc',
      files,
    });
  });

  it('collects valid local skill directories and rejects nonexistent paths', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-skill-local-'));
    try {
      writeFileSync(
        join(dir, SKILL_ENTRY_FILE),
        '---\nname: local-demo\ndescription: from disk\n---\nHello',
      );
      const collected = collectFromLocalPath(dir, {
        skillsDir: join(tmpdir(), 'cairn-isolated-skills'),
        homeDir: join(tmpdir(), 'cairn-isolated-home'),
      });
      expect(collected.files).toHaveLength(1);
      expect(collected.files[0]?.path).toBe(SKILL_ENTRY_FILE);
      expect(collected.blobs).toHaveLength(1);

      expect(() =>
        collectFromLocalPath(join(dir, 'does-not-exist'), {
          skillsDir: join(tmpdir(), 'cairn-isolated-skills'),
          homeDir: join(tmpdir(), 'cairn-isolated-home'),
        }),
      ).toThrow(HttpError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
