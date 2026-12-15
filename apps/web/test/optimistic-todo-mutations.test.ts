import { readFileSync } from 'node:fs';
import path from 'node:path';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

const TODO_MUTATION_KEY = ['todo-mutation'] as const;

describe('optimistic todo mutations concurrency invariant (s267)', () => {
  it('defers query invalidation until the last concurrent todo mutation settles', async () => {
    const qc = new QueryClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const prematureInvalidations: number[] = [];

    const makeDeferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    const runMutation = (subKey: string, promise: Promise<void>) =>
      qc.getMutationCache().build(qc, {
        mutationKey: [...TODO_MUTATION_KEY, subKey],
        mutationFn: () => promise,
        onSuccess: () => {
          const inFlight = qc.isMutating({ mutationKey: TODO_MUTATION_KEY });
          if (inFlight <= 1) {
            void qc.invalidateQueries({ queryKey: ['tasks', 't1'] });
          } else {
            prematureInvalidations.push(inFlight);
          }
        },
      });

    const d1 = makeDeferred();
    const d2 = makeDeferred();
    const d3 = makeDeferred();

    const p1 = runMutation('archive', d1.promise).execute(undefined);
    const p2 = runMutation('archive', d2.promise).execute(undefined);
    const p3 = runMutation('patch', d3.promise).execute(undefined);

    expect(qc.isMutating({ mutationKey: TODO_MUTATION_KEY })).toBe(3);

    d1.resolve();
    await p1;
    expect(invalidateSpy).toHaveBeenCalledTimes(0);

    d2.resolve();
    await p2;
    expect(invalidateSpy).toHaveBeenCalledTimes(0);

    d3.resolve();
    await p3;
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(prematureInvalidations).toEqual([3, 2]);
  });

  it('guards every todo mutation in hooks.ts with TODO_MUTATION_KEY and invalidateTodoScopeWhenSettled', () => {
    const hooksPath = path.resolve(import.meta.dirname, '../src/api/hooks.ts');
    const src = readFileSync(hooksPath, 'utf8');
    const todoMutations = [
      'patchTodo',
      'stopAndDoneTodo',
      'setTodoArchived',
      'deleteTodo',
      'orchestrateTodo',
      'quotaResume',
    ];
    for (const name of todoMutations) {
      const idx = src.indexOf(`${name}: useMutation({`);
      expect(idx, `${name} should exist in hooks.ts`).toBeGreaterThan(-1);
      const slice = src.slice(idx, idx + 1500);
      expect(slice, `${name} must declare a TODO_MUTATION_KEY`).toMatch(
        /mutationKey:\s*(?:TODO_ARCHIVE_MUTATION_KEY|\[\.\.\.TODO_MUTATION_KEY)/,
      );
      expect(slice, `${name} must use invalidateTodoScopeWhenSettled`).toContain(
        'invalidateTodoScopeWhenSettled(',
      );
      expect(slice, `${name} must not call bare invalidateTodoScope`).not.toMatch(
        /\binvalidateTodoScope\(/,
      );
    }
  });
});
