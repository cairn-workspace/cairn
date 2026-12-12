import assert from 'node:assert/strict';
import { join } from 'node:path';

export default async function localScriptsApi({ window, mode, evidenceDir }) {
  await window.goto(new URL('/app/settings/account', window.url()).toString());

  const toggle = window.getByTestId('local-api-toggle');
  await toggle.waitFor({ timeout: 15_000 });
  assert.equal(await toggle.getAttribute('aria-checked'), 'false');

  const urlBadge = window.getByTestId('local-api-url');
  assert.equal(await urlBadge.count(), 0);

  await toggle.click();
  await urlBadge.waitFor({ timeout: 15_000 });
  assert.equal(await toggle.getAttribute('aria-checked'), 'true');
  assert.match((await urlBadge.innerText()).trim(), /^http:\/\/127\.0\.0\.1:\d+$/);

  await window.reload();
  await urlBadge.waitFor({ timeout: 15_000 });
  assert.equal(await toggle.getAttribute('aria-checked'), 'true');

  await window.screenshot({ path: join(evidenceDir, `${mode}-local-scripts-api.png`) });

  await toggle.click();
  await urlBadge.waitFor({ state: 'detached', timeout: 15_000 });
  assert.equal(await toggle.getAttribute('aria-checked'), 'false');
}
