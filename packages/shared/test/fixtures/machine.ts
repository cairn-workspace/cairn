import {
  type MachineCapabilities,
  RUNNER_PROTOCOL_VERSION,
} from '../../src/protocol/machine-capabilities.js';

export function readyMachine<T extends object>(machine: T) {
  const { capabilities, ...fields } = machine as T & {
    capabilities?: MachineCapabilities | null;
  };
  return {
    ...fields,
    capabilities:
      capabilities === null
        ? null
        : {
            mcpServers: [],
            skills: [],
            // A ready machine runs the current runner, inside the dispatch protocol window.
            runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
            ...capabilities,
          },
  };
}
