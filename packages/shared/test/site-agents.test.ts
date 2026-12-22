import { expect, test } from 'vitest';
import { OAR_MANAGED_HARNESSES } from '../src/oar-harnesses.js';

test('the website lists exactly the agents Cairn has adapters for', async () => {
  const listing = new URL('../../../site/src/lib/agents.mjs', import.meta.url).href;
  const { AGENTS, COMMUNITY_AGENTS } = (await import(/* @vite-ignore */ listing)) as Record<
    'AGENTS' | 'COMMUNITY_AGENTS',
    { id: string }[]
  >;
  const product = (community: boolean) =>
    OAR_MANAGED_HARNESSES.filter((harness) => Boolean(harness.community) === community)
      .map(({ id }) => id)
      .sort();
  expect(AGENTS.map(({ id }) => id).sort()).toEqual(product(false));
  expect(COMMUNITY_AGENTS.map(({ id }) => id).sort()).toEqual(product(true));
});
