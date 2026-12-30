import { expect, test } from 'vitest';
import { createTodoBodySchema } from '../src/protocol/todo.js';

test('a new task needs a title or a spec, not neither', () => {
  expect(createTodoBodySchema.safeParse({ title: '', spec: '  ' }).success).toBe(false);
  expect(createTodoBodySchema.safeParse({ title: '', spec: 'do it' }).success).toBe(true);
  expect(createTodoBodySchema.safeParse({ title: 'Report', spec: '' }).success).toBe(true);
});
