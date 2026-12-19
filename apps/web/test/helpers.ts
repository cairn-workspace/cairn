// Shared fixture factories for the web test dir (issue #73).
import { localTodo } from '@fixtures/fixtures.js';
import type { TodoRecord } from '../src/types/records.js';

export const NOW = 1_758_000_000_000;

export function todo(seq: number, phase: TodoRecord['phase']): TodoRecord {
  return { ...localTodo(seq, `task ${seq}`, NOW), phase };
}
