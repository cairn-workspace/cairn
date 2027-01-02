import {
  REQUEST_CODE_TOOL_DEF,
  REQUEST_CONNECTOR_TOOL_DEF,
  REQUEST_SECRET_TOOL_DEF,
  TOOL_NAMES,
} from '@cairn/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDbWithHandle } from '../src/db/client.js';
import { coordinatorCardTools } from '../src/runtime/coordinator/oar-coordinator-card-tools.js';
import * as queryHandlers from '../src/runtime/coordinator/oar-coordinator-mcp-query.js';
import type { CoordinatorMcpDeps } from '../src/runtime/coordinator/oar-coordinator-mcp-validation.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';

describe('coordinator/oar-coordinator-card-tools', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exposes request_secret, request_code, and request_connector tools with shared schemas and delegates invoke', async () => {
    const dbHandle = openDbWithHandle(':memory:');
    try {
      const store = new OarStreamStore({
        db: dbHandle.db,
        streamsDir: '/tmp/cairn-card-tools-test',
      });
      const deps: CoordinatorMcpDeps = {
        db: dbHandle.db,
        store,
        machineHub: {
          connectionId: () => undefined,
          isConnected: () => false,
          onDisconnect: () => () => {},
          sendToMachine: () => false,
        },
        secretBox: { encrypt: (v) => v, decrypt: (v) => v },
        teamId: 'team-card-tools',
        sessionId: 'sess-card-tools',
        attachmentsDir: '/tmp/cairn-card-tools-attachments',
      };
      const tools = coordinatorCardTools(deps);

      expect(tools.map((t) => t.name)).toEqual([
        TOOL_NAMES.requestSecret,
        TOOL_NAMES.requestCode,
        TOOL_NAMES.requestConnector,
      ]);
      expect(tools[0]?.description).toBe(REQUEST_SECRET_TOOL_DEF.description);
      expect(tools[0]?.inputSchema).toBe(REQUEST_SECRET_TOOL_DEF.parameters);
      expect(tools[1]?.description).toBe(REQUEST_CODE_TOOL_DEF.description);
      expect(tools[1]?.inputSchema).toBe(REQUEST_CODE_TOOL_DEF.parameters);
      expect(tools[2]?.description).toBe(REQUEST_CONNECTOR_TOOL_DEF.description);
      expect(tools[2]?.inputSchema).toBe(REQUEST_CONNECTOR_TOOL_DEF.parameters);

      const secretSpy = vi
        .spyOn(queryHandlers, 'handleRequestSecret')
        .mockResolvedValue({ requestId: 'r1', status: 'saved', note: 'stored' });
      const codeSpy = vi
        .spyOn(queryHandlers, 'handleRequestCode')
        .mockResolvedValue({ requestId: 'r2', status: 'linked', note: 'ok' });
      const connectorSpy = vi
        .spyOn(queryHandlers, 'handleRequestConnector')
        .mockResolvedValue({ requestId: 'r3', status: 'connected', note: 'ready' });

      expect(await tools[0]?.invoke({ name: 'API_KEY' })).toEqual({
        requestId: 'r1',
        status: 'saved',
        note: 'stored',
      });
      expect(await tools[1]?.invoke({ prompt: '2FA' })).toEqual({
        requestId: 'r2',
        status: 'linked',
        note: 'ok',
      });
      expect(await tools[2]?.invoke({ connector: 'github' })).toEqual({
        requestId: 'r3',
        status: 'connected',
        note: 'ready',
      });

      expect(secretSpy).toHaveBeenCalledWith(deps, { name: 'API_KEY' });
      expect(codeSpy).toHaveBeenCalledWith(deps, { prompt: '2FA' });
      expect(connectorSpy).toHaveBeenCalledWith(deps, { connector: 'github' });
    } finally {
      dbHandle.close();
    }
  });
});
