import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const source = (rel: string) =>
  readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), 'utf8');

const COORDINATOR_COMPOSER = source('coordinator/composer-surface.tsx');
const COORDINATOR_THREAD = source('coordinator/chief-conversation.tsx');

describe('the Coordinator composer offers a visible stop control and circular ArrowUp send', () => {
  test('the Coordinator composer renders a stop control and circular ArrowUp send', () => {
    expect(COORDINATOR_COMPOSER).toContain("data-testid={stop?.testId ?? 'chief-composer-stop'}");
    expect(COORDINATOR_COMPOSER).toContain('<Square');
    expect(COORDINATOR_COMPOSER).toContain('<ArrowUp');
    expect(COORDINATOR_COMPOSER).not.toContain('CornerDownLeft');
  });

  test('the composer block still wires the turn state and stop handler', () => {
    expect(COORDINATOR_THREAD).toContain("data-turn={canStop ? 'active' : 'idle'}");
    expect(COORDINATOR_THREAD).toContain('onStop: () => stopTurnRef.current?.()');
  });
});
