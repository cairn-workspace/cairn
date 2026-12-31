import type { HostToolDefinition } from '@cairn/oar-runtime';
import {
  REQUEST_CODE_TOOL_DEF,
  REQUEST_CONNECTOR_TOOL_DEF,
  REQUEST_SECRET_TOOL_DEF,
  TOOL_NAMES,
} from '@cairn/shared';
import {
  handleRequestCode,
  handleRequestConnector,
  handleRequestSecret,
} from './oar-coordinator-mcp-query.js';
import type { CoordinatorMcpDeps } from './oar-coordinator-mcp-validation.js';

export function coordinatorCardTools(deps: CoordinatorMcpDeps): HostToolDefinition[] {
  return [
    {
      name: TOOL_NAMES.requestSecret,
      description: REQUEST_SECRET_TOOL_DEF.description,
      inputSchema: REQUEST_SECRET_TOOL_DEF.parameters,
      invoke: (args) => handleRequestSecret(deps, args),
    },
    {
      name: TOOL_NAMES.requestCode,
      description: REQUEST_CODE_TOOL_DEF.description,
      inputSchema: REQUEST_CODE_TOOL_DEF.parameters,
      invoke: (args) => handleRequestCode(deps, args),
    },
    {
      name: TOOL_NAMES.requestConnector,
      description: REQUEST_CONNECTOR_TOOL_DEF.description,
      inputSchema: REQUEST_CONNECTOR_TOOL_DEF.parameters,
      invoke: (args) => handleRequestConnector(deps, args),
    },
  ];
}
