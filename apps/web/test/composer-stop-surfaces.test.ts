import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const source = (rel: string) =>
  readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), 'utf8');

const COORDINATOR_COMPOSER = source('chief/composer-surface.tsx');
const COORDINATOR_THREAD = source('chief/chief-conversation.tsx');
const COORDINATOR_HOME = source('board/home-c.tsx');
const TASK_CONVERSATION = source('oar/worker-conversation.tsx');

describe('the Coordinator composer offers no stop control', () => {
  test('the Coordinator composer renders no stop square', () => {
    expect(COORDINATOR_COMPOSER).not.toContain('chief-composer-stop');
    expect(COORDINATOR_COMPOSER).not.toContain('composer-stop');
  });

  test('the composer block reports the turn state the removed square used to carry', () => {
    expect(COORDINATOR_THREAD).toContain("data-turn={canStop ? 'active' : 'idle'}");
    expect(COORDINATOR_THREAD).toContain('onStop: () => stopTurnRef.current?.()');
  });

  test("only a task's composer turns its send plate into the stop square", () => {
    expect(COORDINATOR_HOME).not.toContain('stopSquare');
    expect(TASK_CONVERSATION).toMatch(/onStop=\{stop\}\s+stopSquare/);
    expect(COORDINATOR_THREAD).toContain('square: stopSquare');
  });
});
