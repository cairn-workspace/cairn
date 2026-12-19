import type { InferResponseType } from 'hono/client';
import type { rpcClient } from './rpc.js';

export type ProvidersEnvelope = InferResponseType<
  (typeof rpcClient.api.teams)[':id']['providers']['$get'],
  200
>;
