import { z } from 'zod';

export const localMcpSourceSchema = z.object({
  machineId: z.string(),
  harness: z.string(),
});
export type LocalMcpSource = z.infer<typeof localMcpSourceSchema>;

export const localMcpEntrySchema = z.object({
  key: z.string(),
  name: z.string(),
  transport: z.enum(['stdio', 'http']),
  command: z.string().nullable(),
  args: z.array(z.string()).nullable(),
  url: z.string().nullable(),
  envKeys: z.array(z.string()),
  sources: z.array(localMcpSourceSchema),
  importable: z.boolean(),
});
export type LocalMcpEntry = z.infer<typeof localMcpEntrySchema>;

export const importLocalMcpBodySchema = z.object({ key: z.string().min(1).max(128) });
export type ImportLocalMcpBody = z.infer<typeof importLocalMcpBodySchema>;

export interface DetectedMcpEntry {
  readonly harness: string;
  readonly name: string;
  readonly transport: 'stdio' | 'http';
  readonly command: string | null;
  readonly args: string[] | null;
  readonly url: string | null;
  readonly secretNames: string[];
  readonly valuesCipher: string | null;
}
