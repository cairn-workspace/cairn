import type { MachineDesktop } from '@cairn/shared';
import { CuaDriverMcpClient } from '../../machine/desktop/cua-driver-mcp.js';
import type { DesktopController } from '../../machine/desktop/desktop-stream-types.js';

const DISABLED_DETAIL = 'Desktop CUA capability is disabled in runner settings';

const DISABLED_DESKTOP: MachineDesktop = Object.freeze({
  ready: false,
  detail: DISABLED_DETAIL,
});

export function createDisabledDesktopController(): DesktopController {
  const mcpClient = new CuaDriverMcpClient();
  return {
    current: () => DISABLED_DESKTOP,
    refresh: async () => DISABLED_DESKTOP,
    resolveToolDriver: () => ({
      binary: null,
      platform: process.platform,
      env: process.env,
      unavailableReason: DISABLED_DETAIL,
    }),
    install: async () => DISABLED_DESKTOP,
    openPermissionSettings: async () => {},
    startDriver: async () => {},
    connectScreen: async () => {
      throw new Error(DISABLED_DETAIL);
    },
    mcpClient,
    close: async () => {
      await mcpClient.close();
    },
  };
}
