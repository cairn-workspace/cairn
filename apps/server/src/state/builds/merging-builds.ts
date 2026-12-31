import type { Db } from '../../db/client.js';

const mergingBuildsByDb = new WeakMap<Db, Set<string>>();

export function mergingBuildsOf(db: Db): Set<string> {
  let set = mergingBuildsByDb.get(db);
  if (set === undefined) {
    set = new Set<string>();
    mergingBuildsByDb.set(db, set);
  }
  return set;
}
