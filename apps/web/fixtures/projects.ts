import type { FixtureSet } from '../src/types/records.js';
import { legacyDone, legacyReview, projectContent, r7 } from './core.js';

export const projectFixture: FixtureSet = {
  todos: [legacyReview, legacyDone],
  now: r7(13, 14),
  project: projectContent,
};
