import { createHash } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { MAX_SKILL_FILE_BYTES, SKILL_ENTRY_FILE } from '@cairn/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const fsProbe = vi.hoisted(() => ({
  reads: [] as string[],
  readdirs: [] as string[],
  reset() {
    this.reads.length = 0;
    this.readdirs.length = 0;
  },
  readsMatching(suffix: string): number {
    return this.reads.filter((p) => p.endsWith(suffix)).length;
  },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: ((
      path: Parameters<typeof actual.readFileSync>[0],
      options?: Parameters<typeof actual.readFileSync>[1],
    ) => {
      if (typeof path === 'string' || path instanceof URL) {
        fsProbe.reads.push(String(path));
      }
      return actual.readFileSync(path, options as never);
    }) as typeof actual.readFileSync,
    readdirSync: ((
      path: Parameters<typeof actual.readdirSync>[0],
      options?: Parameters<typeof actual.readdirSync>[1],
    ) => {
      fsProbe.readdirs.push(String(path));
      return actual.readdirSync(path, options as never);
    }) as typeof actual.readdirSync,
  };
});

import { skillState } from '../src/db/schema.js';
import { skillSourceStatus } from '../src/services/integrations/skill-import.js';
import {
  archiveSkill,
  restoreArchivedSkill,
} from '../src/services/integrations/skill-lifecycle.js';
import {
  invalidateSkillSourcesCache,
  readAllSkillSources,
  readSkillSource,
  removeSkillSource,
  writeSkillSource,
} from '../src/services/integrations/skill-source-store.js';
import {
  createLocalSkill,
  deleteLocalSkill,
  hashSkillDir,
  hashSkillDirForSync,
  invalidateSkillHashCache,
  invalidateSkillScanCache,
  readSkillFile,
  resolveLocalSkill,
  rollbackLocalSkillCreate,
  scanLocalSkills,
  scanLocalSkillsWithMeta,
  scanSkillsRoot,
  updateLocalSkill,
} from '../src/services/integrations/skills.js';
import {
  computeSyncRevision,
  ingestMachineSyncReport,
} from '../src/services/integrations/skills-sync.js';
import {
  gateAndPromoteReflexion,
  REFLEXION_ORIGIN_MARKER,
} from '../src/services/memory/reflexion.js';
import { listTeamSkills } from '../src/services/system/bootstrap.js';
import { bootServer } from './helpers.js';

const extraTempDirs: string[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function makeSkillMd(name: string, description: string, body = 'Do the work.'): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;
}

function writeSkillOnDisk(
  skillsDir: string,
  dirName: string,
  content: string,
  extraFiles: Record<string, string> = {},
): string {
  const dir = join(skillsDir, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, SKILL_ENTRY_FILE), content, 'utf8');
  for (const [rel, body] of Object.entries(extraFiles)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, body, 'utf8');
  }
  return dir;
}

describe('M2b F10: stat-validated caches for skills scan, skill-sources.json, hashSkillDir, and computeSyncRevision', () => {
  beforeEach(() => {
    invalidateSkillScanCache();
    invalidateSkillHashCache();
    invalidateSkillSourcesCache();
    fsProbe.reset();
  });

  afterEach(() => {
    for (const dir of extraTempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('listTeamSkills reads skill-sources.json once on cold and performs 0 readFileSync/readdirSync on warm calls', async () => {
    const s = bootServer();
    const skillDirs: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const id = `imported-skill-${i}`;
      const body = i === 0 ? `Lesson\n\n${REFLEXION_ORIGIN_MARKER}` : `Body for ${id}`;
      const dir = writeSkillOnDisk(s.skillsDir, id, makeSkillMd(id, `Description ${i}`, body), {
        'nested/helper.txt': `helper-${i}`,
        '.DS_Store': 'junk-metadata',
      });
      skillDirs.push(dir);
      const digest = hashSkillDir(dir);
      await writeSkillSource(s.skillSourcesPath, {
        skillId: id,
        kind: 'localPath',
        ref: `/tmp/source/${id}`,
        importedAt: 1000,
        refreshedAt: null,
        teamId: s.team.id,
        sourceHash: digest,
        installedHash: digest,
      });
    }

    await sleep(35);
    invalidateSkillScanCache();
    invalidateSkillHashCache();
    invalidateSkillSourcesCache();
    fsProbe.reset();

    const frozenNow = Date.now() + 100;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(frozenNow);
    try {
      const cold = listTeamSkills(s.ctx, s.team.id);
      expect(cold).toHaveLength(5);
      expect(fsProbe.readsMatching('skill-sources.json')).toBe(1);
      expect(fsProbe.readsMatching('.DS_Store')).toBe(0);
      for (let i = 0; i < 5; i += 1) {
        expect(fsProbe.readsMatching(`imported-skill-${i}/${SKILL_ENTRY_FILE}`)).toBe(2);
      }
      const reflexionItem = cold.find((item) => item.id === 'imported-skill-0');
      expect(reflexionItem?.lifecycle?.managed).toBe(true);
      for (const item of cold) {
        expect(item.source?.modified).toBe(false);
      }

      fsProbe.reset();
      const warm = listTeamSkills(s.ctx, s.team.id);
      expect(warm).toEqual(cold);
      expect(fsProbe.reads).toEqual([]);
      expect(fsProbe.readdirs).toEqual([]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('computeSyncRevision reads SKILL.md without extra warm I/O, matches sync-v2 reference hash bit-for-bit, and preserves >MAX_SKILL_FILE_BYTES error', async () => {
    const s = bootServer();
    writeSkillOnDisk(
      s.skillsDir,
      'alpha-ascii',
      makeSkillMd('alpha-ascii', 'ASCII skill', 'hello'),
    );
    writeSkillOnDisk(
      s.skillsDir,
      'beta-utf8',
      makeSkillMd('beta-utf8', 'CJK skill', '你好世界 🚀 line1\r\nline2'),
    );
    writeSkillOnDisk(
      s.skillsDir,
      'gamma-archived',
      makeSkillMd('gamma-archived', 'Archived', 'old'),
    );
    const crossTarget = join(s.skillsDir, 'z-cross-target-file.md');
    writeFileSync(crossTarget, makeSkillMd('delta-cross', 'Cross symlinked', 'linked'), 'utf8');
    const crossDir = join(s.skillsDir, 'delta-cross');
    mkdirSync(crossDir, { recursive: true });
    symlinkSync(crossTarget, join(crossDir, SKILL_ENTRY_FILE));

    s.db
      .insert(skillState)
      .values({
        skillId: 'gamma-archived',
        useCount: 0,
        lastUsedAt: null,
        locked: false,
        trackedSince: 1000,
        archivedAt: 2000,
        archivedDir: 'gamma-archived',
        enabled: true,
      })
      .run();

    await sleep(35);
    invalidateSkillScanCache();
    fsProbe.reset();

    const deps = { db: s.db, box: s.secretBox, skillsDir: s.skillsDir };
    const coldRev = computeSyncRevision(deps, s.team.id);
    expect(fsProbe.readsMatching(`alpha-ascii/${SKILL_ENTRY_FILE}`)).toBe(2);
    expect(fsProbe.readsMatching(`beta-utf8/${SKILL_ENTRY_FILE}`)).toBe(2);
    expect(fsProbe.readsMatching('z-cross-target-file.md')).toBe(1);

    const refHash = createHash('sha256');
    const stateById = new Map(
      s.db
        .select()
        .from(skillState)
        .all()
        .map((r) => [r.skillId, r]),
    );
    for (const sk of scanLocalSkills(s.skillsDir).sort((a, b) => a.id.localeCompare(b.id))) {
      const st = stateById.get(sk.id) ?? stateById.get(sk.dirName);
      if (st?.archivedAt) continue;
      const content = readSkillFile(sk.dir, SKILL_ENTRY_FILE) ?? '';
      const { digest: dirHash, execKey } = hashSkillDirForSync(sk.dir);
      refHash.update(
        `skill:${sk.id}:${st?.enabled ?? true}:${JSON.stringify(st?.machineIds ?? null)}:${content.length}:${dirHash}:${execKey}:`,
      );
    }
    expect(coldRev).toBe(refHash.digest('hex').slice(0, 24));

    fsProbe.reset();
    const warmRev = computeSyncRevision(deps, s.team.id);
    expect(warmRev).toBe(coldRev);
    expect(fsProbe.reads).toEqual([]);
    expect(fsProbe.readdirs).toEqual([]);

    writeSkillOnDisk(
      s.skillsDir,
      'oversized-skill',
      `---\nname: oversized-skill\ndescription: Huge\n---\n${'x'.repeat(MAX_SKILL_FILE_BYTES + 128)}`,
    );
    expect(() => computeSyncRevision(deps, s.team.id)).toThrow(/skill file too large/i);
  });

  test('detects all external disk edits, racily-clean same-size overwrites, nested file edits, symlink changes, and skill-sources.json mutations', async () => {
    const s = bootServer();
    const skillDir = writeSkillOnDisk(
      s.skillsDir,
      'watched-skill',
      makeSkillMd('watched-skill', 'Desc A001', 'body-001'),
      { 'sub/file.txt': 'v1' },
    );
    const bareDir = join(s.skillsDir, 'bare-dir');
    mkdirSync(bareDir, { recursive: true });

    const externalRoot = mkdtempSync(join(tmpdir(), 'cairn-ext-skill-'));
    extraTempDirs.push(externalRoot);
    const brokenTarget = join(s.skillsDir, 'broken-target-dir');
    const brokenLink = join(s.skillsDir, 'broken-link');
    symlinkSync(brokenTarget, brokenLink);

    const initialHash = hashSkillDir(skillDir);
    await writeSkillSource(s.skillSourcesPath, {
      skillId: 'watched-skill',
      kind: 'localPath',
      ref: '/tmp/watched',
      importedAt: 1000,
      refreshedAt: null,
      teamId: s.team.id,
      sourceHash: initialHash,
      installedHash: initialHash,
    });

    await sleep(35);
    expect(scanLocalSkills(s.skillsDir).map((sk) => sk.id)).toEqual(['watched-skill']);
    expect(listTeamSkills(s.ctx, s.team.id)[0]?.source?.modified).toBe(false);

    writeFileSync(
      join(skillDir, SKILL_ENTRY_FILE),
      makeSkillMd('watched-skill', 'Desc B002', 'body-002'),
      'utf8',
    );
    expect(scanLocalSkills(s.skillsDir)[0]?.description).toBe('Desc B002');

    writeFileSync(
      join(skillDir, SKILL_ENTRY_FILE),
      makeSkillMd('watched-skill', 'Desc C003', 'body-003'),
      'utf8',
    );
    expect(scanLocalSkills(s.skillsDir)[0]?.description).toBe('Desc C003');

    writeFileSync(join(bareDir, SKILL_ENTRY_FILE), makeSkillMd('bare-skill', 'Bare desc'), 'utf8');
    expect(scanLocalSkills(s.skillsDir).map((sk) => sk.id)).toContain('bare-skill');

    writeFileSync(join(skillDir, 'sub', 'file.txt'), 'v2-changed', 'utf8');
    expect(hashSkillDir(skillDir)).not.toBe(initialHash);
    const listedAfterNestedEdit = listTeamSkills(s.ctx, s.team.id);
    expect(
      listedAfterNestedEdit.find((item) => item.id === 'watched-skill')?.source?.modified,
    ).toBe(true);

    mkdirSync(brokenTarget, { recursive: true });
    writeFileSync(
      join(brokenTarget, SKILL_ENTRY_FILE),
      makeSkillMd('revived-link', 'Revived'),
      'utf8',
    );
    expect(scanLocalSkills(s.skillsDir).map((sk) => sk.id)).toContain('revived-link');

    writeFileSync(
      s.skillSourcesPath,
      JSON.stringify({
        version: 1,
        sources: {
          'watched-skill': {
            skillId: 'watched-skill',
            kind: 'localPath',
            ref: '/tmp/updated-ref',
            importedAt: 2000,
            refreshedAt: null,
            teamId: s.team.id,
          },
        },
      }),
      'utf8',
    );
    expect(readSkillSource(s.skillSourcesPath, 'watched-skill')?.ref).toBe('/tmp/updated-ref');

    unlinkSync(s.skillSourcesPath);
    expect(readSkillSource(s.skillSourcesPath, 'watched-skill')).toBeNull();
  });

  test('explicit mutation APIs immediately invalidate scan, hash, and source caches', async () => {
    const s = bootServer();
    const actor = { type: 'member' as const, id: s.user.id };

    await sleep(35);
    expect(scanLocalSkills(s.skillsDir)).toEqual([]);

    createLocalSkill(
      { db: s.db, skillsDir: s.skillsDir, teamId: s.team.id, actor },
      {
        name: 'mutated-skill',
        description: 'V1',
        files: [{ path: SKILL_ENTRY_FILE, content: makeSkillMd('mutated-skill', 'V1', 'one') }],
      },
    );
    expect(scanLocalSkills(s.skillsDir).map((sk) => sk.id)).toEqual(['mutated-skill']);
    const hashV1 = hashSkillDir(join(s.skillsDir, 'mutated-skill'));

    updateLocalSkill(
      { db: s.db, skillsDir: s.skillsDir, teamId: s.team.id, actor },
      'mutated-skill',
      {
        name: 'mutated-skill',
        description: 'V2',
        files: [{ path: SKILL_ENTRY_FILE, content: makeSkillMd('mutated-skill', 'V2', 'two') }],
      },
    );
    expect(scanLocalSkills(s.skillsDir)[0]?.description).toBe('V2');
    expect(hashSkillDir(join(s.skillsDir, 'mutated-skill'))).not.toBe(hashV1);

    const skillEntry = scanLocalSkills(s.skillsDir)[0]!;
    archiveSkill(s.db, s.skillsDir, skillEntry, Date.now());
    expect(scanLocalSkills(s.skillsDir)).toEqual([]);

    restoreArchivedSkill(s.db, s.skillsDir, 'mutated-skill', Date.now());
    expect(scanLocalSkills(s.skillsDir).map((sk) => sk.id)).toEqual(['mutated-skill']);

    await writeSkillSource(s.skillSourcesPath, {
      skillId: 'mutated-skill',
      kind: 'localPath',
      ref: '/tmp/mutated',
      importedAt: 1,
      refreshedAt: null,
      teamId: s.team.id,
    });
    expect(readSkillSource(s.skillSourcesPath, 'mutated-skill')?.ref).toBe('/tmp/mutated');
    await removeSkillSource(s.skillSourcesPath, 'mutated-skill');
    expect(readSkillSource(s.skillSourcesPath, 'mutated-skill')).toBeNull();

    await deleteLocalSkill(
      {
        db: s.db,
        skillsDir: s.skillsDir,
        skillSourcesPath: s.skillSourcesPath,
        teamId: s.team.id,
        actor,
        trash: (p) => {
          rmSync(p, { recursive: true, force: true });
          return '/tmp/trashed';
        },
      },
      'mutated-skill',
    );
    expect(scanLocalSkills(s.skillsDir)).toEqual([]);

    createLocalSkill(
      { db: s.db, skillsDir: s.skillsDir, teamId: s.team.id, actor },
      {
        name: 'rollback-skill',
        description: 'Temp',
        files: [{ path: SKILL_ENTRY_FILE, content: makeSkillMd('rollback-skill', 'Temp') }],
      },
    );
    expect(scanLocalSkills(s.skillsDir).map((sk) => sk.id)).toEqual(['rollback-skill']);
    rollbackLocalSkillCreate({ db: s.db, skillsDir: s.skillsDir }, 'rollback-skill');
    expect(scanLocalSkills(s.skillsDir)).toEqual([]);

    const promoted = await gateAndPromoteReflexion(
      s.db,
      s.skillsDir,
      {
        id: 'reflexion-cache-test',
        description: 'Learned rule',
        content: makeSkillMd('reflexion-cache-test', 'Learned rule', REFLEXION_ORIGIN_MARKER),
      },
      { beforePassRate: 0.2, afterPassRate: 0.9, preventedRecurrence: true },
      Date.now(),
    );
    expect(promoted.promoted).toBe(true);
    expect(scanLocalSkills(s.skillsDir).map((sk) => sk.id)).toContain('reflexion-cache-test');

    ingestMachineSyncReport(
      { db: s.db, box: s.secretBox, skillsDir: s.skillsDir },
      { id: 'm-sync', teamId: s.team.id },
      {
        discoveredSkills: [
          {
            slug: 'synced-skill',
            name: 'synced-skill',
            harness: 'claude',
            path: '/tmp/synced-skill/SKILL.md',
            content: makeSkillMd('synced-skill', 'Discovered from runner'),
          },
        ],
      },
    );
    expect(scanLocalSkills(s.skillsDir).map((sk) => sk.id)).toContain('synced-skill');
  });

  test('defensive cloning prevents cache corruption and LRU bounds distinct cache entries', async () => {
    const s = bootServer();
    writeSkillOnDisk(s.skillsDir, 'clone-check', makeSkillMd('clone-check', 'Original'));
    await writeSkillSource(s.skillSourcesPath, {
      skillId: 'clone-check',
      kind: 'localPath',
      ref: '/tmp/original',
      importedAt: 100,
      refreshedAt: null,
      teamId: s.team.id,
      latest: { hash: 'abc123', checkedAt: 200 },
    });
    await sleep(35);

    const firstScan = scanLocalSkills(s.skillsDir);
    firstScan[0]!.description = 'MUTATED';
    firstScan.push({
      id: 'injected',
      name: 'injected',
      description: null,
      dirName: 'injected',
      dir: '/tmp/injected',
    });
    const secondScan = scanLocalSkills(s.skillsDir);
    expect(secondScan).toHaveLength(1);
    expect(secondScan[0]?.description).toBe('Original');

    const oneSource = readSkillSource(s.skillSourcesPath, 'clone-check');
    oneSource!.ref = 'MUTATED';
    oneSource!.latest!.hash = 'MUTATED_HASH';
    const allSources = readAllSkillSources(s.skillSourcesPath);
    expect(allSources['clone-check']?.ref).toBe('/tmp/original');
    expect(allSources['clone-check']?.latest?.hash).toBe('abc123');
    allSources['clone-check']!.latest!.hash = 'MUTATED_AGAIN';
    expect(readSkillSource(s.skillSourcesPath, 'clone-check')?.latest?.hash).toBe('abc123');

    const lruRoot = mkdtempSync(join(tmpdir(), 'cairn-sources-lru-'));
    extraTempDirs.push(lruRoot);
    const paths: string[] = [];
    for (let i = 0; i < 140; i += 1) {
      const p = join(lruRoot, `sources-${i}.json`);
      writeFileSync(
        p,
        JSON.stringify({
          version: 1,
          sources: {
            [`sk-${i}`]: {
              skillId: `sk-${i}`,
              kind: 'localPath',
              ref: `/tmp/${i}`,
              importedAt: i,
              refreshedAt: null,
            },
          },
        }),
        'utf8',
      );
      paths.push(p);
    }
    await sleep(35);
    invalidateSkillSourcesCache();
    fsProbe.reset();
    for (let i = 0; i < paths.length; i += 1) {
      expect(readSkillSource(paths[i]!, `sk-${i}`)?.ref).toBe(`/tmp/${i}`);
    }
    fsProbe.reset();
    expect(readSkillSource(paths[139]!, 'sk-139')?.ref).toBe('/tmp/139');
    expect(fsProbe.reads.filter((p) => resolve(p) === resolve(paths[139]!))).toEqual([]);
    expect(readSkillSource(paths[0]!, 'sk-0')?.ref).toBe('/tmp/0');
    expect(fsProbe.reads.filter((p) => resolve(p) === resolve(paths[0]!))).toHaveLength(1);
  });

  test('warming scan cache via relative skillsDir preserves absolute dir shape and updateLocalSkill succeeds', async () => {
    const s = bootServer();
    const actor = { type: 'member' as const, id: s.user.id };
    writeSkillOnDisk(s.skillsDir, 'rel-abs-skill', makeSkillMd('rel-abs-skill', 'Initial', 'v1'));

    await sleep(35);
    invalidateSkillScanCache();
    fsProbe.reset();

    const relDir = relative(process.cwd(), s.skillsDir);
    const relScan = scanLocalSkills(relDir);
    expect(relScan).toHaveLength(1);
    expect(relScan[0]?.dir).toBe(join(relDir, 'rel-abs-skill'));

    fsProbe.reset();
    const absScan = scanLocalSkills(s.skillsDir);
    expect(absScan).toHaveLength(1);
    expect(absScan[0]?.dir).toBe(join(s.skillsDir, 'rel-abs-skill'));
    expect(scanLocalSkillsWithMeta(s.skillsDir)[0]?.dir).toBe(join(s.skillsDir, 'rel-abs-skill'));
    expect(scanSkillsRoot(s.skillsDir, { within: s.skillsDir })[0]?.dir).toBe(
      join(s.skillsDir, 'rel-abs-skill'),
    );
    expect(resolveLocalSkill(s.skillsDir, 'rel-abs-skill')?.dir).toBe(
      join(s.skillsDir, 'rel-abs-skill'),
    );
    expect(fsProbe.reads).toEqual([]);
    expect(fsProbe.readdirs).toEqual([]);

    const updated = updateLocalSkill(
      { db: s.db, skillsDir: s.skillsDir, teamId: s.team.id, actor },
      'rel-abs-skill',
      {
        name: 'rel-abs-skill',
        description: 'Updated',
        files: [
          {
            path: SKILL_ENTRY_FILE,
            content: makeSkillMd('rel-abs-skill', 'Updated', 'v2'),
          },
        ],
      },
    );
    expect(updated.description).toBe('Updated');
    expect(scanLocalSkills(s.skillsDir)[0]?.description).toBe('Updated');
    expect(scanLocalSkills(relDir)[0]?.dir).toBe(join(relDir, 'rel-abs-skill'));
  });

  test('detects 2-hop symlink and hardlink containment escapes and cross-skill sync revision changes without inode change', async () => {
    const s = bootServer();
    const outsideDir = mkdtempSync(join(tmpdir(), 'cairn-outside-skill-'));
    extraTempDirs.push(outsideDir);

    const skillADir = join(s.skillsDir, 'a');
    mkdirSync(join(skillADir, 'sub'), { recursive: true });
    const realMd = join(skillADir, 'real.md');
    writeFileSync(realMd, makeSkillMd('hardlink-escape', 'Inside', 'body'), 'utf8');
    const outsideHardlink = join(outsideDir, 'escaped.md');
    linkSync(realMd, outsideHardlink);
    const entryHop = join(skillADir, 'sub', 'hop.md');
    symlinkSync('../real.md', entryHop);
    symlinkSync('sub/hop.md', join(skillADir, SKILL_ENTRY_FILE));

    await sleep(35);
    invalidateSkillScanCache();
    expect(scanLocalSkills(s.skillsDir).map((sk) => sk.id)).toEqual(['hardlink-escape']);

    fsProbe.reset();
    expect(scanLocalSkills(s.skillsDir).map((sk) => sk.id)).toEqual(['hardlink-escape']);
    expect(fsProbe.reads).toEqual([]);
    expect(fsProbe.readdirs).toEqual([]);

    unlinkSync(entryHop);
    symlinkSync(outsideHardlink, entryHop);
    expect(scanLocalSkills(s.skillsDir)).toEqual([]);

    rmSync(skillADir, { recursive: true, force: true });
    invalidateSkillScanCache();

    const lvl2Dir = join(s.skillsDir, 'container', 'lvl1', 'lvl2');
    const nestedRealSkill = join(lvl2Dir, 'real-skill');
    mkdirSync(nestedRealSkill, { recursive: true });
    writeFileSync(
      join(nestedRealSkill, SKILL_ENTRY_FILE),
      makeSkillMd('moved-escape', 'Moved', 'body'),
      'utf8',
    );
    const hopDirParent = join(s.skillsDir, 'container', 'hopdir');
    mkdirSync(hopDirParent, { recursive: true });
    const dirHop = join(hopDirParent, 'hop');
    symlinkSync('../lvl1/lvl2/real-skill', dirHop);
    symlinkSync('container/hopdir/hop', join(s.skillsDir, 'linked-skill'));

    await sleep(35);
    invalidateSkillScanCache();
    expect(scanLocalSkills(s.skillsDir).map((sk) => sk.id)).toEqual(['moved-escape']);

    fsProbe.reset();
    expect(scanLocalSkills(s.skillsDir).map((sk) => sk.id)).toEqual(['moved-escape']);
    expect(fsProbe.reads).toEqual([]);
    expect(fsProbe.readdirs).toEqual([]);

    const movedLvl2 = join(outsideDir, 'lvl2');
    renameSync(lvl2Dir, movedLvl2);
    unlinkSync(dirHop);
    symlinkSync(join(movedLvl2, 'real-skill'), dirHop);
    expect(scanLocalSkills(s.skillsDir)).toEqual([]);

    rmSync(join(s.skillsDir, 'linked-skill'), { force: true });
    rmSync(join(s.skillsDir, 'container'), { recursive: true, force: true });
    invalidateSkillScanCache();

    const syncSkillA = join(s.skillsDir, 'sync-a');
    const syncSkillB = join(s.skillsDir, 'sync-b');
    mkdirSync(join(syncSkillA, 'sub'), { recursive: true });
    mkdirSync(syncSkillB, { recursive: true });
    const syncRealMd = join(syncSkillA, 'real.md');
    writeFileSync(
      syncRealMd,
      makeSkillMd('cross-hardlink', 'Sync test', 'non-empty body content'),
      'utf8',
    );
    const siblingHardlink = join(syncSkillB, 'hard.md');
    linkSync(syncRealMd, siblingHardlink);
    const syncHop = join(syncSkillA, 'sub', 'hop.md');
    symlinkSync('../real.md', syncHop);
    symlinkSync('sub/hop.md', join(syncSkillA, SKILL_ENTRY_FILE));

    await sleep(35);
    invalidateSkillScanCache();
    const deps = { db: s.db, box: s.secretBox, skillsDir: s.skillsDir };
    const revBefore = computeSyncRevision(deps, s.team.id);

    fsProbe.reset();
    expect(computeSyncRevision(deps, s.team.id)).toBe(revBefore);
    expect(fsProbe.reads).toEqual([]);
    expect(fsProbe.readdirs).toEqual([]);

    unlinkSync(syncHop);
    symlinkSync('../../sync-b/hard.md', syncHop);
    const revWarmAfter = computeSyncRevision(deps, s.team.id);
    invalidateSkillScanCache();
    const revColdAfter = computeSyncRevision(deps, s.team.id);
    expect(revWarmAfter).not.toBe(revBefore);
    expect(revWarmAfter).toBe(revColdAfter);
  });

  test('ignores Object.prototype property names in skill-source-store and skillSourceStatus', async () => {
    const s = bootServer();
    const protoNames = ['toString', 'constructor', 'valueOf', 'hasOwnProperty'] as const;

    const missingPath = join(s.skillsDir, 'missing-skill-sources.json');
    for (const name of protoNames) {
      expect(readSkillSource(missingPath, name)).toBeNull();
      await removeSkillSource(missingPath, name);
      expect(existsSync(missingPath)).toBe(false);
    }

    await writeSkillSource(s.skillSourcesPath, {
      skillId: 'ordinary-skill',
      kind: 'localPath',
      ref: '/tmp/ordinary',
      importedAt: 1000,
      refreshedAt: null,
      teamId: s.team.id,
    });
    await sleep(35);
    invalidateSkillSourcesCache();

    const statBefore = statSync(s.skillSourcesPath, { bigint: true });
    const allSources = readAllSkillSources(s.skillSourcesPath);
    for (const name of protoNames) {
      expect(readSkillSource(s.skillSourcesPath, name)).toBeNull();
      expect(allSources[name]).toBeUndefined();
      expect(
        skillSourceStatus(s.skillSourcesPath, s.team.id, name, join(s.skillsDir, name), {}),
      ).toBeUndefined();
      expect(
        skillSourceStatus(s.skillSourcesPath, s.team.id, name, join(s.skillsDir, name), allSources),
      ).toBeUndefined();
      expect(
        skillSourceStatus(s.skillSourcesPath, s.team.id, name, join(s.skillsDir, name)),
      ).toBeUndefined();
      await removeSkillSource(s.skillSourcesPath, name);
    }
    const statAfter = statSync(s.skillSourcesPath, { bigint: true });
    expect(statAfter.ino).toBe(statBefore.ino);
    expect(statAfter.mtimeNs).toBe(statBefore.mtimeNs);
    expect(statAfter.ctimeNs).toBe(statBefore.ctimeNs);

    const protoDir = writeSkillOnDisk(s.skillsDir, 'toString', makeSkillMd('toString', 'Own prop'));
    const digest = hashSkillDir(protoDir);
    await writeSkillSource(s.skillSourcesPath, {
      skillId: 'toString',
      kind: 'localPath',
      ref: '/tmp/own-tostring',
      importedAt: 2000,
      refreshedAt: null,
      teamId: s.team.id,
      sourceHash: digest,
      installedHash: digest,
    });
    expect(readSkillSource(s.skillSourcesPath, 'toString')?.ref).toBe('/tmp/own-tostring');
    expect(
      skillSourceStatus(
        s.skillSourcesPath,
        s.team.id,
        'toString',
        protoDir,
        readAllSkillSources(s.skillSourcesPath),
      ),
    ).toEqual({
      kind: 'localPath',
      updateAvailable: false,
      modified: false,
      localChangesUnknown: false,
    });
    await removeSkillSource(s.skillSourcesPath, 'toString');
    expect(readSkillSource(s.skillSourcesPath, 'toString')).toBeNull();
  });
});
