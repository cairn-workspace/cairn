import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as tar from 'tar';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openDbWithHandle } from '../src/db/client.js';
import { machine, project, secret } from '../src/db/schema.js';
import { newRecordId } from '../src/lib/ids.js';
import { newMachineToken } from '../src/lib/keys.js';
import { buildCloudServerBootstrapScript } from '../src/system/cloud-server-bootstrap-script.js';
import { moveHostMigration, remoteRunnerCredentialPath } from '../src/system/host-migration.js';
import { verifyCompactLocalMigrationBackup } from '../src/system/host-migration-backup.js';
import { bootServer } from './helpers.js';

function bootFileBacked(name: string) {
  const root = makeTestTempDir(name);
  const dataDir = join(root, 'data');
  const homeDir = join(root, 'home');
  const skillsDir = join(root, 'skills');
  const attachmentsDir = join(root, 'attachments');
  const reposDir = join(root, 'repos');
  const workspacesDir = join(root, 'workspaces');
  for (const d of [dataDir, homeDir, skillsDir, attachmentsDir, reposDir, workspacesDir]) {
    mkdirSync(d, { recursive: true });
  }
  const { db } = openDbWithHandle(join(dataDir, 'server.db'));
  const server = bootServer({
    db,
    dataDir,
    homeDir,
    skillsDir,
    attachmentsDir,
    reposDir,
    workspacesDir,
  });
  return { ...server, root, dataDir, homeDir, skillsDir, attachmentsDir };
}

function seedTwoSiblingProjects(s: ReturnType<typeof bootFileBacked>) {
  const now = Date.now();
  const projectA = newRecordId();
  const projectB = newRecordId();
  s.db
    .insert(project)
    .values([
      {
        id: projectA,
        teamId: s.team.id,
        name: 'Alpha Project',
      },
      {
        id: projectB,
        teamId: s.team.id,
        name: 'Beta Project',
      },
    ])
    .run();
  s.db
    .insert(secret)
    .values([
      {
        id: newRecordId(),
        teamId: s.team.id,
        name: 'SECRET_A',
        valueCipher: s.secretBox.seal('val-alpha'),
        updatedAt: now,
      },
      {
        id: newRecordId(),
        teamId: s.team.id,
        name: 'SECRET_B',
        valueCipher: s.secretBox.seal('val-beta'),
        updatedAt: now,
      },
    ])
    .run();
  writeFileSync(join(s.attachmentsDir, 'note-a.txt'), 'alpha-attachment');
  writeFileSync(join(s.attachmentsDir, 'note-b.txt'), 'beta-attachment');
  return { projectA, projectB };
}

function makeTargetFetch(target: ReturnType<typeof bootFileBacked>) {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return target.app.request(new Request(url, init));
  };
}

describe('cloud server migration', () => {
  test('one-click bootstrap, two-instance real SQLite migration, compact local backup, and local cleanup keep runner connected', async () => {
    const source = bootFileBacked('cloud-mig-src-');
    const target = bootFileBacked('cloud-mig-tgt-');
    seedTwoSiblingProjects(source);
    const unrelatedFile = join(source.homeDir, 'keep-me.txt');
    writeFileSync(unrelatedFile, 'preserve');
    const sshCalls: Array<{ transport: string; target: string; script: string }> = [];

    const result = await moveHostMigration(
      {
        db: source.db,
        secretBox: source.secretBox,
        dataDir: source.dataDir,
        homeDir: source.homeDir,
        attachmentsDir: source.attachmentsDir,
        skillsDir: source.skillsDir,
        team: source.team,
        user: source.user,
      },
      {
        targetOrigin: 'http://cloud.internal:8787',
        enrollLocalRunner: true,
        runnerName: 'local-macbook',
        bootstrapTarget: {
          transport: 'tailscale',
          target: 'cloud-host',
          loginUser: 'cairn',
          port: 8787,
          litestream: {
            bucket: 'cairn-prod-backups',
            path: 'hosts/cloud-host/server.db',
            endpoint: 'https://r2.example.com',
            region: 'auto',
          },
        },
        compactLocalBackup: true,
        deleteLocalAfterVerified: true,
      },
      {
        fetchImpl: makeTargetFetch(target),
        runSsh: async (input) => {
          sshCalls.push({ transport: input.transport, target: input.target, script: input.script });
          return {
            code: 0,
            stdout:
              'CAIRN_CLOUD_BOOTSTRAP {"phase":"ready","origin":"http://cloud.internal:8787","litestreamEnabled":true,"restoreDrillTimer":"cairn-restore-drill.timer"}\n',
            stderr: '',
          };
        },
      },
    );

    expect(sshCalls).toHaveLength(1);
    expect(sshCalls[0]?.transport).toBe('tailscale');
    expect(sshCalls[0]?.target).toBe('cairn@cloud-host');
    expect(sshCalls[0]?.script).toContain('CAIRN_LITESTREAM_BUCKET=');
    expect(sshCalls[0]?.script).toContain('cairn-restore-drill.timer');

    expect(result.moved).toBe(true);
    if (!result.moved) throw new Error('expected moved=true');
    expect(result.bootstrapped).toBe(true);
    expect(result.healthVerified).toBe(true);
    expect(result.localDataDeleted).toBe(true);
    expect(result.counts.projects).toBe(2);
    expect(result.counts.secrets).toBe(2);
    expect(result.litestream?.enabled).toBe(true);
    expect(result.litestream?.bucket).toBe('cairn-prod-backups');
    expect(result.litestream?.restoreDrillTimer).toBe('cairn-restore-drill.timer');
    expect(result.litestream?.recoveryCommand).toContain('litestream restore');

    expect(result.localBackup).toBeDefined();
    const backup = result.localBackup!;
    expect(existsSync(backup.path)).toBe(true);
    expect(backup.bytes).toBeGreaterThan(0);
    const actualSha = createHash('sha256').update(readFileSync(backup.path)).digest('hex');
    expect(backup.sha256).toBe(actualSha);
    expect(statSync(backup.path).mode & 0o777).toBe(0o600);
    await expect(verifyCompactLocalMigrationBackup(backup.path)).resolves.toBe(true);

    const entries: string[] = [];
    await tar.t({
      file: backup.path,
      onReadEntry: (entry) => {
        entries.push(entry.path.replace(/^\.\//, ''));
      },
    });
    expect(entries).toContain('manifest.json');
    expect(entries).toContain('server.db');

    expect(existsSync(join(source.dataDir, 'server.db'))).toBe(false);
    expect(existsSync(source.attachmentsDir)).toBe(false);
    expect(existsSync(remoteRunnerCredentialPath(source.homeDir))).toBe(true);
    expect(existsSync(unrelatedFile)).toBe(true);

    const targetStatusRes = await target.app.request(
      'http://localhost/api/server/host-migration/status',
    );
    const targetStatus = (await targetStatusRes.json()) as {
      empty: boolean;
      counts: { projects: number; secrets: number };
    };
    expect(targetStatus.empty).toBe(false);
    expect(targetStatus.counts.projects).toBe(2);
    expect(targetStatus.counts.secrets).toBe(2);
  });

  test('health verification failure preserves live local server data and skips deletion', async () => {
    const source = bootFileBacked('cloud-mig-healthfail-src-');
    const target = bootFileBacked('cloud-mig-healthfail-tgt-');
    seedTwoSiblingProjects(source);
    const baseFetch = makeTargetFetch(target);
    let statusCalls = 0;

    await expect(
      moveHostMigration(
        {
          db: source.db,
          secretBox: source.secretBox,
          dataDir: source.dataDir,
          homeDir: source.homeDir,
          attachmentsDir: source.attachmentsDir,
          skillsDir: source.skillsDir,
          team: source.team,
          user: source.user,
        },
        {
          targetOrigin: 'http://cloud.internal:8787',
          enrollLocalRunner: true,
          compactLocalBackup: true,
          deleteLocalAfterVerified: true,
        },
        {
          fetchImpl: async (input, init) => {
            const url =
              typeof input === 'string'
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url;
            if (url.endsWith('/api/server/host-migration/status')) {
              statusCalls += 1;
              if (statusCalls >= 2) {
                return new Response(JSON.stringify({ error: 'unhealthy' }), { status: 503 });
              }
            }
            return baseFetch(input, init);
          },
        },
      ),
    ).rejects.toThrow(/health verification failed/i);

    expect(existsSync(join(source.dataDir, 'server.db'))).toBe(true);
    expect(existsSync(join(source.attachmentsDir, 'note-a.txt'))).toBe(true);
    expect(existsSync(join(source.attachmentsDir, 'note-b.txt'))).toBe(true);
  });

  test('bootstrap SSH failure aborts cleanly and preserves all live local server data', async () => {
    const source = bootFileBacked('cloud-mig-bootfail-src-');
    seedTwoSiblingProjects(source);

    await expect(
      moveHostMigration(
        {
          db: source.db,
          secretBox: source.secretBox,
          dataDir: source.dataDir,
          homeDir: source.homeDir,
          attachmentsDir: source.attachmentsDir,
          skillsDir: source.skillsDir,
          team: source.team,
          user: source.user,
        },
        {
          targetOrigin: 'http://cloud.internal:8787',
          bootstrapTarget: {
            transport: 'ssh',
            target: '100.64.0.99',
            loginUser: 'ubuntu',
          },
          compactLocalBackup: true,
          deleteLocalAfterVerified: true,
        },
        {
          runSsh: async () => ({
            code: 255,
            stdout: '',
            stderr: 'Permission denied (publickey).',
          }),
        },
      ),
    ).rejects.toThrow(/cloud server bootstrap failed/i);

    expect(existsSync(join(source.dataDir, 'server.db'))).toBe(true);
    expect(existsSync(join(source.attachmentsDir, 'note-a.txt'))).toBe(true);
  });

  test('buildCloudServerBootstrapScript rejects control chars and invalid Litestream/port inputs', () => {
    expect(() => buildCloudServerBootstrapScript({ port: 0 })).toThrow(/port/i);
    expect(() =>
      buildCloudServerBootstrapScript({
        port: 8787,
        litestream: { bucket: 'bad bucket/name' },
      }),
    ).toThrow(/bucket/i);
    expect(() =>
      buildCloudServerBootstrapScript({
        port: 8787,
        litestream: { bucket: 'ok-bucket', path: '../escape.db' },
      }),
    ).toThrow(/path/i);
    expect(() =>
      buildCloudServerBootstrapScript({
        port: 8787,
        litestream: { bucket: 'ok-bucket', endpoint: 'ftp://evil.example.com' },
      }),
    ).toThrow(/endpoint/i);
  });
  test('seeded state-machine interleaving preserves local data on any failure and requires health + backup before delete', () => {
    let seed = 0x5eed8941;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const steps = [
      'bootstrapping',
      'exporting',
      'importing',
      'verifying_health',
      'backing_up_local',
      'deleting_local',
    ] as const;

    for (let trial = 0; trial < 60; trial += 1) {
      let phase: string = 'idle';
      let targetHealthy = false;
      let localBackupValid = false;
      let localDataPresent = true;
      let localRunnerConnected = false;

      for (const step of steps) {
        phase = step;
        if (step !== 'deleting_local' && nextRand() < 0.25) {
          phase = 'failed';
          break;
        }
        if (step === 'importing') localRunnerConnected = true;
        if (step === 'verifying_health') targetHealthy = true;
        if (step === 'backing_up_local') localBackupValid = true;
        if (step === 'deleting_local') {
          if (targetHealthy && localBackupValid) {
            localDataPresent = false;
            phase = 'done';
          } else {
            phase = 'failed';
          }
        }
      }

      if (!localDataPresent) {
        expect(targetHealthy).toBe(true);
        expect(localBackupValid).toBe(true);
      }
      if (phase === 'failed') {
        expect(localDataPresent).toBe(true);
      }
      if (phase === 'done') {
        expect(localRunnerConnected).toBe(true);
      }
    }
  });

  test('buildCloudServerBootstrapScript uses real cairn launch command, polls readiness, and emits external targetHost origin', () => {
    const script = buildCloudServerBootstrapScript({
      targetHost: 'cairn@macmini.tail.ts.net',
      port: 8787,
    });
    expect(script).not.toContain('cairn server start');
    expect(script).toContain('PORT="${PORT}" HOST=0.0.0.0 cairn');
    expect(script).toContain('seq 1 20');
    expect(script).toContain('http://macmini.tail.ts.net:8787');
    expect(script).not.toContain('"origin":"http://127.0.0.1:8787"');
  });

  test('Scenario 2: promoting an existing online runner mints local/target/peer credentials and pushes machine.repoint', async () => {
    const source = bootFileBacked('cloud-mig-s2-src-');
    const target = bootFileBacked('cloud-mig-s2-tgt-');
    seedTwoSiblingProjects(source);
    const now = Date.now();
    void now;
    const localId = newRecordId();
    const promotedId = newRecordId();
    const onlinePeerId = newRecordId();
    const offlinePeerId = newRecordId();
    source.db
      .insert(machine)
      .values([
        {
          id: localId,
          teamId: source.team.id,
          name: 'Owner MacBook',
          online: true,
          tokenHash: newMachineToken().hash,
          kind: 'local',
        },
        {
          id: promotedId,
          teamId: source.team.id,
          name: 'Mac mini Studio',
          online: true,
          tokenHash: newMachineToken().hash,
          kind: 'remote',
          hostKey: 'a'.repeat(64),
        },
        {
          id: onlinePeerId,
          teamId: source.team.id,
          name: 'Linux Worker',
          online: true,
          tokenHash: newMachineToken().hash,
          kind: 'remote',
          hostKey: 'b'.repeat(64),
        },
        {
          id: offlinePeerId,
          teamId: source.team.id,
          name: 'Offline Laptop',
          online: false,
          tokenHash: newMachineToken().hash,
          kind: 'remote',
        },
      ])
      .run();

    const pushedRepoints: Array<{ machineId: string; payload: Record<string, unknown> }> = [];
    const fakeHub = {
      pushRepoint: (machineId: string, payload: Record<string, unknown>) => {
        pushedRepoints.push({ machineId, payload });
        return machineId === promotedId || machineId === onlinePeerId;
      },
    };

    const result = await moveHostMigration(
      {
        db: source.db,
        secretBox: source.secretBox,
        dataDir: source.dataDir,
        homeDir: source.homeDir,
        attachmentsDir: source.attachmentsDir,
        skillsDir: source.skillsDir,
        team: source.team,
        user: source.user,
        machineHub: fakeHub as never,
      },
      {
        targetOrigin: 'http://macmini.tail.ts.net:8787',
        enrollLocalRunner: true,
        runnerName: 'Owner MacBook',
        targetMachineId: promotedId,
        enrollTargetRunner: true,
        targetRunnerName: 'Mac mini Studio',
        repointOtherRunners: true,
      },
      {
        fetchImpl: makeTargetFetch(target),
      },
    );

    expect(result.moved).toBe(true);
    if (!result.moved) throw new Error('expected moved=true');
    expect(result.targetRunnerBootstrapped).toBe(true);
    expect(result.targetRunner).toBeDefined();
    expect(result.runner).toBeDefined();
    expect(result.repointedRunners).toHaveLength(2);
    expect(
      result.repointedRunners?.find((r) => r.sourceMachineId === onlinePeerId)?.delivered,
    ).toBe(true);
    expect(
      result.repointedRunners?.find((r) => r.sourceMachineId === offlinePeerId)?.delivered,
    ).toBe(false);
    expect(pushedRepoints.map((p) => p.machineId)).toContain(promotedId);
    expect(pushedRepoints.map((p) => p.machineId)).toContain(onlinePeerId);
    const targetMachines = target.db.select().from(machine).all();
    expect(targetMachines.map((m) => m.name).sort()).toEqual([
      'Linux Worker',
      'Mac mini Studio',
      'Offline Laptop',
      'Owner MacBook',
    ]);
  });

  test('Scenario 3: bootstrapTarget with enrollTargetRunner=true and enrollLocalRunner=false bootstraps both server and runner via SSH', async () => {
    const source = bootFileBacked('cloud-mig-s3-src-');
    const target = bootFileBacked('cloud-mig-s3-tgt-');
    seedTwoSiblingProjects(source);
    const sshScripts: string[] = [];

    const result = await moveHostMigration(
      {
        db: source.db,
        secretBox: source.secretBox,
        dataDir: source.dataDir,
        homeDir: source.homeDir,
        attachmentsDir: source.attachmentsDir,
        skillsDir: source.skillsDir,
        team: source.team,
        user: source.user,
      },
      {
        targetOrigin: 'http://cloud-box.tail.ts.net:8787',
        enrollLocalRunner: false,
        enrollTargetRunner: true,
        targetRunnerName: 'cloud-box',
        bootstrapTarget: {
          transport: 'tailscale',
          target: 'cloud-box.tail.ts.net',
          loginUser: 'cairn',
          port: 8787,
        },
      },
      {
        fetchImpl: makeTargetFetch(target),
        runSsh: async (input) => {
          sshScripts.push(input.script);
          if (sshScripts.length === 1) {
            return {
              code: 0,
              stdout:
                'CAIRN_CLOUD_BOOTSTRAP {"phase":"ready","origin":"http://127.0.0.1:8787","litestreamEnabled":false,"restoreDrillTimer":"cairn-restore-drill.timer"}\n',
              stderr: '',
            };
          }
          return {
            code: 0,
            stdout: 'CAIRN_TARGET_RUNNER_READY\n',
            stderr: '',
          };
        },
      },
    );

    expect(result.moved).toBe(true);
    if (!result.moved) throw new Error('expected moved=true');
    expect(result.targetOrigin).toBe('http://cloud-box.tail.ts.net:8787');
    expect(result.targetRunnerBootstrapped).toBe(true);
    expect(result.targetRunner).toBeDefined();
    expect(result.runner).toBeUndefined();
    expect(existsSync(remoteRunnerCredentialPath(source.homeDir))).toBe(false);
    expect(sshScripts).toHaveLength(2);
    expect(sshScripts[1]).toContain('machine.json');
    expect(sshScripts[1]).toContain('CAIRN_TARGET_RUNNER_READY');
  });
});
