import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { parse } from 'yaml';
import { PREVIEW_SCHEDULE_CRON } from './desktop-preview-decide.mjs';

const ROOT = new URL('../../../', import.meta.url);
const read = (path) => readFileSync(new URL(path, ROOT), 'utf8');

const WORKFLOWS = [
  { name: 'tauri-mac-build.yml', path: '.github/workflows/tauri-mac-build.yml' },
  { name: 'tauri-win-build.yml', path: '.github/workflows/tauri-win-build.yml' },
].map((entry) => ({ ...entry, yaml: parse(read(entry.path)) }));

function triggers(doc) {
  return doc.on ?? doc.true;
}

function jobs(doc) {
  return doc.jobs;
}

describe('tauri build workflows publish only the desktop-preview release', () => {
  for (const { name, yaml } of WORKFLOWS) {
    it(`${name} schedules only the 6h preview build and has no channel input`, () => {
      const crons = triggers(yaml).schedule.map((entry) => entry.cron);
      assert.deepEqual(crons, [PREVIEW_SCHEDULE_CRON]);
      assert.equal(triggers(yaml).workflow_dispatch.inputs.channel, undefined);
    });

    it(`${name} serializes runs per ref and marks the release Latest`, () => {
      assert.doesNotMatch(String(yaml.concurrency.group), /channel|stable/);
      const publish = jobs(yaml)['publish-release'];
      assert.match(String(publish.if), /github\.event_name == 'schedule'/);
      const run = publish.steps.at(-1).run;
      assert.match(run, /--latest\b/);
      assert.doesNotMatch(run, /latest_flag|--latest=false|--prerelease(?!=false)/);
      assert.match(run, /latest-\$\{platform_key\}\.json|latest-windows-x86_64\.json/);
    });
  }
});

describe('updater feed matches what the workflows upload', () => {
  it('updater.rs reads only the desktop-preview manifests', () => {
    const updater = read('apps/tauri/src-tauri/src/updater.rs');
    assert.match(updater, /releases\/download\/desktop-preview"/);
    assert.doesNotMatch(updater, /desktop-stable|UPDATE_CHANNEL/);
  });

  it('both workflows upload per-target and shared latest.json for the resolved tag', () => {
    for (const { name, yaml } of WORKFLOWS) {
      const run = jobs(yaml)['publish-release'].steps.at(-1).run;
      assert.match(run, /latest\.json/, `${name} must upload latest.json`);
      assert.match(
        run,
        /latest-\$\{platform_key\}\.json|latest-windows-x86_64\.json/,
        `${name} must upload the per-target manifest consumed by {{target}}-{{arch}}`,
      );
    }
  });

  it('both workflows stamp updater endpoints matching tauri.conf.json for cairn-workspace/cairn', () => {
    const tauriConf = JSON.parse(read('apps/tauri/src-tauri/tauri.conf.json'));
    const expectedEndpoints = tauriConf.plugins.updater.endpoints;
    assert.deepEqual(expectedEndpoints, [
      'https://github.com/cairn-workspace/cairn/releases/download/desktop-preview/latest-{{target}}-{{arch}}.json',
      'https://github.com/cairn-workspace/cairn/releases/download/desktop-preview/latest.json',
    ]);
    for (const { name, yaml } of WORKFLOWS) {
      const buildJob = Object.values(jobs(yaml)).find(
        (job) =>
          Array.isArray(job.steps) &&
          job.steps.some((s) => /Stamp preview semver/i.test(String(s.name ?? ''))),
      );
      assert.ok(buildJob, `${name} must have a build job that stamps tauri.conf.json`);
      const stampStep = buildJob.steps.find((s) =>
        /Stamp preview semver/i.test(String(s.name ?? '')),
      );
      const run = String(stampStep.run ?? '');
      assert.doesNotMatch(
        run,
        /github\.com\/xiechimon\/cairn\//,
        `${name} must not stamp retired xiechimon/cairn updater URLs`,
      );
      const channel = stampStep.env?.BUILD_CHANNEL ?? 'preview';
      const resolvedRun = run.replace(/\$\{process\.env\.BUILD_CHANNEL\}/g, channel);
      for (const endpoint of expectedEndpoints) {
        assert.ok(
          resolvedRun.includes(endpoint),
          `${name} must stamp updater endpoint ${endpoint}`,
        );
      }
    }
  });

  it('release ops scripts default to cairn-workspace/cairn instead of retired xiechimon/cairn', () => {
    const scripts = [
      'scripts/ops/release/desktop-release-lag.mjs',
      'scripts/ops/release/desktop-preview-decide.mjs',
      'scripts/ops/release/release-gate.mjs',
      'scripts/ops/release/release-tip.mjs',
      'scripts/ops/release/runner-release-decide.mjs',
    ];
    for (const scriptPath of scripts) {
      const content = read(scriptPath);
      assert.doesNotMatch(
        content,
        /xiechimon\/cairn/,
        `${scriptPath} must not reference retired xiechimon/cairn`,
      );
      assert.match(
        content,
        /cairn-workspace\/cairn/,
        `${scriptPath} must default to cairn-workspace/cairn`,
      );
    }
  });
});
