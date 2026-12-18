import type { StreamEvent } from './api.js';

export type SnapshotKey =
  | 'bootstrap'
  | 'todos'
  | 'tasks'
  | 'projects'
  | 'notifications'
  | 'chief'
  | 'chiefThreads'
  | 'machines'
  | 'computers'
  | `messages:${string}`;

export interface Invalidation {
  keys: SnapshotKey[];
  reconcile: boolean;
}

const NONE: Invalidation = { keys: [], reconcile: false };

export function invalidationFor(event: StreamEvent): Invalidation {
  switch (event.type) {
    case 'todo':
      return { keys: ['todos', 'tasks'], reconcile: false };
    case 'notification':
      return { keys: ['notifications'], reconcile: false };
    case 'chief.updated':
      return { keys: ['chief', 'chiefThreads'], reconcile: false };
    case 'machine_presence':
      return { keys: ['machines'], reconcile: false };
    case 'computer.state':
      return { keys: ['computers'], reconcile: false };
    case 'project.updated':
      return { keys: ['projects'], reconcile: false };
    case 'message': {
      const id = typeof event.conversationId === 'string' ? event.conversationId : null;
      return {
        keys: id === null ? ['chiefThreads'] : [`messages:${id}`, 'chiefThreads'],
        reconcile: false,
      };
    }
    case 'step':
      return { keys: ['todos', 'tasks'], reconcile: false };
    case 'reconcile':
    case 'reconnect':
      return { keys: ['bootstrap'], reconcile: true };
    default:
      return NONE;
  }
}
