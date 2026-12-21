import { z } from 'zod';

export const FIND_THREAD_DEFAULT_LIMIT = 10;
export const FIND_THREAD_MAX_LIMIT = 25;
export const READ_THREAD_DEFAULT_LIMIT = 20;
export const READ_THREAD_MAX_LIMIT = 50;

export const findThreadParamsSchema = z.object({
  query: z.string().trim().min(1).optional(),
  file: z.string().trim().min(1).optional(),
  projectId: z.string().trim().min(1).optional(),
  limit: z.number().int().min(1).max(FIND_THREAD_MAX_LIMIT).optional(),
});

export type FindThreadParams = z.infer<typeof findThreadParamsSchema>;

export const readThreadParamsSchema = z.object({
  threadId: z.string().trim().min(1),
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(READ_THREAD_MAX_LIMIT).optional(),
});

export type ReadThreadParams = z.infer<typeof readThreadParamsSchema>;

export interface FindThreadHit {
  readonly threadId: string;
  readonly title: string;
  readonly projectId: string | null;
  readonly timestamp: string;
  readonly snippet: string;
  readonly files: readonly string[];
  readonly messageCount: number;
}

export interface FindThreadResult {
  readonly trust: 'untrusted-history';
  readonly summary: string;
  readonly hits: readonly FindThreadHit[];
}

export interface ReadThreadMessage {
  readonly id: string;
  readonly index: number;
  readonly role: 'user' | 'assistant' | 'system';
  readonly timestamp: string;
  readonly text: string;
  readonly files: readonly string[];
}

export interface ReadThreadResult {
  readonly trust: 'untrusted-history';
  readonly threadId: string;
  readonly title: string;
  readonly projectId: string | null;
  readonly offset: number;
  readonly limit: number;
  readonly totalMessages: number;
  readonly nextOffset: number | null;
  readonly hasMore: boolean;
  readonly files: readonly string[];
  readonly messages: readonly ReadThreadMessage[];
}
