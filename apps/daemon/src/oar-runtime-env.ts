import type {
  HarnessRuntime,
  MachineOarWorkerCredentialRequest,
  MachineOarWorkerCredentialResponse,
} from '@cairn/shared';

export type FetchOarWorkerCredential = (
  input: MachineOarWorkerCredentialRequest,
) => Promise<MachineOarWorkerCredentialResponse>;

export interface RuntimeEnvResolverOptions {
  readonly home: string;
  readonly userHome?: string;
  readonly fetchCredential: FetchOarWorkerCredential;
}

/**
 * All OAR harnesses execute directly against the target machine's local CLI
 * installation and host environment without CLAUDE_CONFIG_DIR / CODEX_HOME
 * directory isolation or server-injected credential tokens.
 */
export function createRuntimeEnvResolver(
  _options: RuntimeEnvResolverOptions,
): (input: {
  runtime: HarnessRuntime;
  accountId: string | undefined;
  sessionId: string;
  runEpoch: number;
}) => Promise<Readonly<Record<string, string>>> {
  return async () => ({});
}
