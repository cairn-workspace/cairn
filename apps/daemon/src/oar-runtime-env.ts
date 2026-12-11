import type {
  HarnessRuntime,
  MachineOarWorkerCredentialRequest,
  MachineOarWorkerCredentialResponse,
} from '@cairn/shared';
import { RuntimeHomeMaterializer } from './runtime-homes.js';

export type FetchOarWorkerCredential = (
  input: MachineOarWorkerCredentialRequest,
) => Promise<MachineOarWorkerCredentialResponse>;

export interface RuntimeEnvResolverOptions {
  readonly home: string;
  readonly userHome?: string;
  readonly fetchCredential: FetchOarWorkerCredential;
}

export function createRuntimeEnvResolver(
  options: RuntimeEnvResolverOptions,
): (input: {
  runtime: HarnessRuntime;
  accountId: string | undefined;
  sessionId: string;
  runEpoch: number;
}) => Promise<Readonly<Record<string, string>>> {
  return async ({ runtime, accountId, sessionId, runEpoch }) => {
    if (runtime !== 'claude') return {};
    if (!accountId) {
      throw new Error('claude worker dispatched without an accountId');
    }
    const materialized = new RuntimeHomeMaterializer(options.home, options.userHome).materialize({
      harness: 'claude',
      accountId,
      sessionId,
    });
    const credential = await options.fetchCredential({ sessionId, runEpoch });
    return {
      CLAUDE_CONFIG_DIR: materialized.configDir,
      ...credential.env,
    };
  };
}
