import { test } from "nsh/test";
import { FEATURES } from "./map";
import { visit } from "./walk";

for (const feature of FEATURES) {
  test(`${feature.id}: its steps lead there`, async () => {
    const app = await visit(feature);
    for (const id of feature.also ?? []) await app.waitFor(id);
  });
}
