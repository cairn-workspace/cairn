import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { backfillHelperSpools, createHelperSpoolStore } from '../src/runtime/oar/helper-upload.js';

describe('helper-upload error visibility (#6365)', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true });
    }
  });

  it('warns when helper spool contains corrupted NDJSON lines', async () => {
    const home = await mkdtemp(join(tmpdir(), 'cairn-helper-spool-'));
    dirs.push(home);
    const store = createHelperSpoolStore(home);
    await mkdir(store.directory, { recursive: true });
    await writeFile(join(store.directory, 'helper-s1.jsonl'), '{corrupt-line\n', 'utf8');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    store.listPending();

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).toContain('helper-upload');
  });

  it('warns when backfillHelperSpools fails to post interrupted status', async () => {
    const home = await mkdtemp(join(tmpdir(), 'cairn-helper-backfill-'));
    dirs.push(home);
    const store = createHelperSpoolStore(home);
    store.append('sess-bf-1', 1, [
      {
        oarSeq: 1,
        at: Date.now(),
        kind: 'raw_event',
        payload: { type: 'text', text: 'hi' },
      } as never,
    ]);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const count = await backfillHelperSpools({
      store,
      transport: {
        post: async (path: string) => {
          if (path.includes('status')) {
            throw new Error('server returned 503');
          }
          return { acceptedSeq: 1 };
        },
      } as never,
    });

    expect(count).toBe(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = String(warnSpy.mock.calls[0]?.[0] ?? '');
    expect(logged).toContain('sess-bf-1');
    expect(logged).toContain('server returned 503');
  });
});
