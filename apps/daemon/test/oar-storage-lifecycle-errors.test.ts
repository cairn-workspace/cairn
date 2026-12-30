import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOarLifecycleStore } from '../src/engine/oar/lifecycle-store.js';
import { loadPersistedVendors } from '../src/engine/oar/runner-accounts/storage.js';
import { OarWorkerSessionDispatcher } from '../src/engine/oar/worker-stream-dispatcher.js';

describe('OAR storage, lifecycle-store, and stream-dispatcher error visibility (#6365)', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true });
    }
  });

  it('warns when persisted runner-accounts state file is corrupted instead of silently resetting', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cairn-acct-corrupt-'));
    dirs.push(dir);
    const statePath = join(dir, 'accounts.json');
    await writeFile(statePath, '{corrupt-accounts-json', 'utf8');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const loaded = loadPersistedVendors(statePath);

    expect(loaded.vendors.claude.accounts).toEqual({});
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).toContain('runner-accounts');
  });

  it('warns when lifecycle-store skips corrupted NDJSON lines or fails to read a spool', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cairn-spool-corrupt-'));
    dirs.push(dir);
    const store = createOarLifecycleStore(dir);
    await mkdir(store.directory, { recursive: true });
    await writeFile(
      join(store.directory, 'worker-sess-corrupt-1.unacked.jsonl'),
      '{not-json\n{"seq":1,"event":{"type":"status","status":"running"}}\n',
      'utf8',
    );
    await mkdir(join(store.directory, 'worker-sess-unreadable.unacked.jsonl'));

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    store.unackedBufferFor('sess-corrupt-1');
    store.unackedBufferFor('sess-unreadable');

    expect(warnSpy).toHaveBeenCalledTimes(2);
    const allLogs = warnSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(allLogs).toContain('sess-corrupt-1');
    expect(allLogs).toContain('sess-unreadable');
  });

  it('warns when worker-stream-dispatcher onError handler itself throws', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dispatcher = new OarWorkerSessionDispatcher({
      runSession: async () => {
        throw new Error('root failure');
      },
      append: async () => ({
        sessionId: 'sess-err-1',
        runEpoch: 1,
        accepted: 0,
        duplicates: 0,
        lastGlobalSeq: 0,
      }),
      reportStatus: async () => ({ ok: true }),
      onError: () => {
        throw new Error('onError sink exploded');
      },
    });
    dispatcher.enqueue({
      type: 'oar.worker',
      sessionId: 'sess-err-1',
      runEpoch: 1,
      runtime: 'codex',
      prompt: 'hi',
    });
    await dispatcher.dispose();

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = String(warnSpy.mock.calls[0]?.[0] ?? '');
    expect(logged).toContain('sess-err-1');
    expect(logged).toContain('onError sink exploded');
  });
});
