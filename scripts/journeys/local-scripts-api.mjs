import assert from 'node:assert/strict';
import { join } from 'node:path';

export default async function localScriptsApi({ window, mode, evidenceDir }) {
  await window.goto(new URL('/app/settings/account', window.url()).toString());

  await window.getByTestId('account-appearance').waitFor({ timeout: 15_000 });
  assert.equal(await window.getByTestId('local-api-toggle').count(), 0);
  assert.equal(await window.getByTestId('account-local-api').count(), 0);

  const response = await window.evaluate(async () => {
    const res = await fetch('/api/local-api');
    return { status: res.status, text: await res.text() };
  });
  assert.equal(response.status, 200);
  const status = JSON.parse(response.text);
  assert.equal(status.enabled, true);
  assert.equal(status.running, true);
  assert.equal(status.envControlled, false);
  assert.match(status.url ?? '', /^http:\/\/127\.0\.0\.1:\d+$/);

  await window.screenshot({ path: join(evidenceDir, `${mode}-local-scripts-api.png`) });
}
