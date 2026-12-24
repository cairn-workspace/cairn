import { type ChildProcess, spawn } from 'node:child_process';
import type { z } from 'zod';
import { childEnv } from '../child-env.js';

export const ENGINE_WORKER_READY = 0;

export interface EngineReply {
  readonly id: number;
  readonly error?: string | undefined;
}

export interface EngineWorker<Reply> {
  readonly ready: Promise<void>;
  ask(request: object): Promise<Reply>;
  stop(): void;
}

export function startEngineWorker<Reply extends EngineReply>(options: {
  readonly command: string;
  readonly args: readonly string[];
  readonly replySchema: z.ZodType<Reply>;
  readonly errorOf: (message: string) => Error;
}): EngineWorker<Reply> {
  const { errorOf } = options;
  const child: ChildProcess = spawn(options.command, [...options.args], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    serialization: 'advanced',
    env: childEnv(),
    windowsHide: true,
  });
  const waiting = new Map<
    number,
    { resolve: (reply: Reply) => void; reject: (error: Error) => void }
  >();
  let lastId = ENGINE_WORKER_READY;
  const expectReply = (id: number) =>
    new Promise<Reply>((resolve, reject) => waiting.set(id, { resolve, reject }));
  const fail = (message: string) => {
    for (const { reject } of waiting.values()) reject(errorOf(message));
    waiting.clear();
  };
  const ready = expectReply(ENGINE_WORKER_READY).then(() => {});
  child.on('message', (raw) => {
    const reply = options.replySchema.parse(raw);
    const caller = waiting.get(reply.id);
    waiting.delete(reply.id);
    if (reply.error !== undefined) caller?.reject(errorOf(reply.error));
    else caller?.resolve(reply);
  });
  child.on('error', (error) => fail(error.message));
  child.on('exit', () => fail('The speech engine stopped'));
  return {
    ready,
    ask(request) {
      if (!child.connected) return Promise.reject(errorOf('The speech engine stopped'));
      lastId += 1;
      const answer = expectReply(lastId);
      child.send({ ...request, id: lastId });
      return answer;
    },
    stop() {
      child.kill();
    },
  };
}

export async function serveEngine<Request extends { readonly id: number }>(
  requestSchema: z.ZodType<Request>,
  load: () => Promise<(request: Request) => Promise<object>>,
): Promise<void> {
  const reply = (message: EngineReply) => process.send?.(message);
  const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
  process.once('disconnect', () => process.exit(0));
  try {
    const answer = await load();
    let queue = Promise.resolve();
    process.on('message', (raw) => {
      const request = requestSchema.parse(raw);
      queue = queue.then(async () => {
        try {
          reply({ ...(await answer(request)), id: request.id });
        } catch (error) {
          reply({ id: request.id, error: messageOf(error) });
        }
      });
    });
    reply({ id: ENGINE_WORKER_READY });
  } catch (error) {
    reply({ id: ENGINE_WORKER_READY, error: messageOf(error) });
    process.exitCode = 1;
    process.disconnect?.();
  }
}
