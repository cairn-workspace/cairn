export const DISPATCH_REJECT_CODES = {
  runnerDiskLow: 'runner_disk_low',
  runnerMemoryLow: 'runner_memory_low',
  projectMaxConcurrent: 'project_max_concurrent',
  runtimeUnsupported: 'runtime_unsupported',
  capabilityMismatch: 'capability_mismatch',
  noSignedInRunner: 'no-signed-in-runner',
  projectOnOtherMachine: 'project-on-other-machine',
} as const;

export const CLIENT_ERROR_CODES = {
  sessionClosed: 'session_closed',
  sessionNotFound: 'session_not_found',
  staleRunEpoch: 'stale_run_epoch',
  cursorExpired: 'cursor_expired',
  worktreeDirty: 'worktree-dirty',
} as const;

export const WS_SUBPROTOCOL_PREFIXES = {
  screen: 'cairn-screen.',
  pty: 'cairn-pty.',
  transcribe: 'cairn-transcribe.',
} as const;
