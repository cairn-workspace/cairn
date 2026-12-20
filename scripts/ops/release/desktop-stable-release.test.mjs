import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { parse } from 'yaml';
import {
  channelReleaseTag,
  DEFAULT_CHANNEL,
  PREVIEW_SCHEDULE_CRON,
  resolveReleaseChannel,
  STABLE_SCHEDULE_CRON,
} from './desktop-preview-decide.mjs';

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

describe('desktop-stable release channel resolution', () => {
  it('publishes stable on the stable cron and preview on the preview cron', () => {
    assert.equal(STABLE_SCHEDULE_CRON, '0 3 * * *');
    assert.equal(PREVIEW_SCHEDULE_CRON, '0 */6 * * *');
    assert.equal(
      resolveReleaseChannel({ input: '', eventName: 'schedule', schedule: STABLE_SCHEDULE_CRON }),
      'stable',
    );
    assert.equal(
      resolveReleaseChannel({ input: '', eventName: 'schedule', schedule: PREVIEW_SCHEDULE_CRON }),
      DEFAULT_CHANNEL,
    );
  });

  it('keeps an explicit dispatch channel authoritative and defaults safely', () => {
    assert.equal(
      resolveReleaseChannel({
        input: 'stable',
        eventName: 'schedule',
        schedule: PREVIEW_SCHEDULE_CRON,
      }),
      'stable',
    );
    assert.equal(
      resolveReleaseChannel({
        input: 'preview',
        eventName: 'schedule',
        schedule: STABLE_SCHEDULE_CRON,
      }),
      'preview',
    );
    assert.equal(
      resolveReleaseChannel({ input: '', eventName: 'push', schedule: '' }),
      DEFAULT_CHANNEL,
    );
    assert.equal(
      channelReleaseTag(
        resolveReleaseChannel({ input: '', eventName: 'schedule', schedule: STABLE_SCHEDULE_CRON }),
      ),
      'desktop-stable',
    );
  });
});

describe('tauri build workflows auto-publish desktop-stable', () => {
  for (const { name, yaml } of WORKFLOWS) {
    it(`${name} schedules a daily stable build alongside the 6h preview build`, () => {
      const crons = triggers(yaml).schedule.map((entry) => entry.cron);
      assert.ok(
        crons.includes(STABLE_SCHEDULE_CRON),
        `${name} must schedule ${STABLE_SCHEDULE_CRON}`,
      );
      assert.ok(
        crons.includes(PREVIEW_SCHEDULE_CRON),
        `${name} must keep ${PREVIEW_SCHEDULE_CRON}`,
      );
    });

    it(`${name} resolves the channel from the schedule instead of hardcoding preview`, () => {
      const decide = jobs(yaml).decide.steps.find((step) =>
        String(step.run ?? '').includes('desktop-preview-decide.mjs'),
      );
      assert.ok(decide, `${name} decide job must run desktop-preview-decide.mjs`);
      // GitHub Actions expression strings; kept as concatenation so they are not templates.
      assert.equal(decide.env.DESKTOP_CHANNEL, '$' + '{{ inputs.channel }}');
      assert.equal(decide.env.GITHUB_EVENT_NAME, '$' + '{{ github.event_name }}');
      assert.equal(decide.env.SCHEDULE_CRON, '$' + '{{ github.event.schedule }}');
    });

    it(`${name} separates stable and preview concurrency so neither blocks the other`, () => {
      const group = String(yaml.concurrency.group);
      assert.match(group, /inputs\.channel/);
      assert.match(group, /stable/);
      assert.match(group, /preview/);
    });

    it(`${name} publishes every scheduled channel and marks only the preview release as Latest`, () => {
      const publish = jobs(yaml)['publish-release'];
      assert.match(String(publish.if), /github\.event_name == 'schedule'/);
      const run = publish.steps.at(-1).run;
      assert.match(run, /if \[ "\$CHANNEL" = "preview" \]; then/);
      assert.match(run, /latest_flag="--latest=false"/);
      assert.match(run, /latest_flag="--latest"/);
      assert.doesNotMatch(run, /--prerelease(?!=false)/);
      assert.match(run, /latest-\$\{platform_key\}\.json|latest-windows-x86_64\.json/);
    });
  }
});

describe('stable updater feed matches what the workflows upload', () => {
  it('updater.rs points the stable channel at desktop-stable manifests', () => {
    const updater = read('apps/tauri/src-tauri/src/updater.rs');
    assert.match(
      updater,
      /releases\/download\/desktop-stable\/latest-\{\{target\}\}-\{\{arch\}\}\.json/,
    );
    assert.match(updater, /releases\/download\/desktop-stable\/latest\.json/);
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
});
