import { afterEach, describe, expect, test, vi } from 'vitest';

const { createPiRuntimeMock, existsSyncMock } = vi.hoisted(() => ({
  createPiRuntimeMock: vi.fn(() => ({ id: 'pi-mock' })),
  existsSyncMock: vi.fn(() => false),
}));

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    existsSync: existsSyncMock,
  };
});

vi.mock('@botiverse/oar/runtimes/pi', async () => {
  const actual = await vi.importActual<typeof import('@botiverse/oar/runtimes/pi')>(
    '@botiverse/oar/runtimes/pi',
  );
  return {
    ...actual,
    createPiRuntime: createPiRuntimeMock,
  };
});

import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';

afterEach(() => {
  createPiRuntimeMock.mockClear();
  existsSyncMock.mockReset();
  existsSyncMock.mockReturnValue(false);
});

describe('createCoordinatorRuntimeRegistry Pi projectTrusted', () => {
  test('passes projectTrusted: false on the default subprocess branch', () => {
    existsSyncMock.mockReturnValue(false);
    createCoordinatorRuntimeRegistry();
    expect(createPiRuntimeMock).toHaveBeenCalledTimes(1);
    expect(createPiRuntimeMock).toHaveBeenCalledWith({
      execution: 'subprocess',
      projectTrusted: false,
    });
  });

  test('passes projectTrusted: false on the sibling pi-rpc-entry.mjs branch', () => {
    existsSyncMock.mockReturnValue(true);
    createCoordinatorRuntimeRegistry();
    expect(createPiRuntimeMock).toHaveBeenCalledTimes(1);
    expect(createPiRuntimeMock).toHaveBeenCalledWith({
      execution: 'subprocess',
      command: process.execPath,
      args: [expect.stringMatching(/pi-rpc-entry\.mjs$/)],
      projectTrusted: false,
    });
  });
});
