import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { machineSubtitleLine } from '../../apps/nsh/src/lib/machine-subtitle.ts';

test('offline machine subtitle does not duplicate hostname when title already shows it', () => {
  assert.equal(
    machineSubtitleLine({
      title: 'xmon-mac.local',
      spec: '',
      hostname: 'xmon-mac.local',
      id: 'm_1',
    }),
    '',
  );

  assert.equal(
    machineSubtitleLine({
      title: 'Studio',
      spec: '',
      hostname: 'xmon-mac.local',
      id: 'm_1',
    }),
    'xmon-mac.local',
  );

  assert.equal(
    machineSubtitleLine({
      title: 'xmon-mac.local',
      spec: 'macOS 15 · M4 Max',
      hostname: 'xmon-mac.local',
      id: 'm_1',
    }),
    'macOS 15 · M4 Max',
  );

  assert.equal(
    machineSubtitleLine({
      title: 'm_1',
      spec: '',
      hostname: '',
      id: 'm_1',
    }),
    '',
  );
});

test('default settingsSection starts on general to match SettingsWindow history', () => {
  const stateSrc = readFileSync('apps/nsh/src/store/app-store/state.ts', 'utf8');
  assert.match(stateSrc, /settingsSection = signal<SettingsSectionId>\("general"\)/);
});
