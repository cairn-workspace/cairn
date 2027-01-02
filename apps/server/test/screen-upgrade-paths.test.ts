import { describe, expect, it } from 'vitest';
import { screenUpgradePath } from '../src/machines/screen-upgrade-paths.js';

describe('machines/screen-upgrade-paths', () => {
  it('parses viewer and machine computer-screen WebSocket paths with 64-char lowercase hex channel ids', () => {
    const channelId = 'a1b2c3d4'.repeat(8);
    expect(screenUpgradePath(`/api/computer-screen/${channelId}`)).toEqual({
      gateway: 'computer',
      side: 'viewer',
      channelId,
    });
    expect(screenUpgradePath(`/api/machine/computer-screen/${channelId}`)).toEqual({
      gateway: 'computer',
      side: 'machine',
      channelId,
    });

    expect(screenUpgradePath(`/api/computer-screen/${channelId.toUpperCase()}`)).toBeNull();
    expect(screenUpgradePath(`/api/computer-screen/${channelId.slice(0, 63)}`)).toBeNull();
    expect(screenUpgradePath(`/api/computer-screen/${channelId}/extra`)).toBeNull();
    expect(screenUpgradePath('/api/other')).toBeNull();
  });
});
