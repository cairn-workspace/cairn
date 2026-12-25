import assert from 'node:assert/strict';
import test from 'node:test';
import { machineSubtitleLine } from '../../apps/nsh/src/lib/machine-subtitle.ts';

test('offline machine subtitle does not duplicate hostname when title already shows it', () => {
  assert.equal(
    machineSubtitleLine({
      title: 'build-mac.local',
      spec: '',
      hostname: 'build-mac.local',
      id: 'm_1',
    }),
    '',
  );

  assert.equal(
    machineSubtitleLine({
      title: 'Studio',
      spec: '',
      hostname: 'build-mac.local',
      id: 'm_1',
    }),
    'build-mac.local',
  );

  assert.equal(
    machineSubtitleLine({
      title: 'build-mac.local',
      spec: 'macOS 15 · M4 Max',
      hostname: 'build-mac.local',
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
