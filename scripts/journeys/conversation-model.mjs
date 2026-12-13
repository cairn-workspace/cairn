import assert from 'node:assert/strict';
import { join } from 'node:path';
import { startStubProvider, useAsCoordinatorModel } from '../coordinator-journey-model.mjs';

const turnModels = [];
function replyChunks(request) {
  const isTurn = (request.tools?.length ?? 0) > 0;
  if (isTurn) turnModels.push(request.model);
  const text = {
    choices: [
      {
        index: 0,
        delta: { role: 'assistant', content: isTurn ? `answered by ${request.model}` : '' },
      },
    ],
  };
  const stop = { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
  return [text, stop];
}

async function addSecondModel(window) {
  const failed = await window.evaluate(async () => {
    const [team] = await (await fetch('/api/teams')).json();
    const providers = await (await fetch(`/api/teams/${team.id}/providers`)).json();
    const gateway = (providers.providers ?? providers).find(
      (provider) => provider.providerId === 'journey-gateway',
    );
    const response = await fetch(`/api/teams/${team.id}/providers/${gateway.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        models: [
          { id: 'journey-model', name: 'journey-model' },
          { id: 'journey-model-b', name: 'journey-model-b' },
        ],
      }),
    });
    if (!response.ok) return `${response.status}: ${await response.text()}`;
    const favorites = await fetch(`/api/teams/${team.id}/top-models`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        models: ['journey-model', 'journey-model-b'].map((modelId) => ({
          provider: 'journey-gateway',
          modelId,
          thinkingLevel: null,
        })),
        updatedAt: null,
      }),
    });
    return favorites.ok ? null : `${favorites.status}: ${await favorites.text()}`;
  });
  assert.equal(failed, null, `add second model and favourites: ${failed}`);
}

async function send(window, text) {
  const input = window.getByTestId('chief-composer-input').first();
  await input.click();
  await window.keyboard.type(text);
  await window.keyboard.press('Enter');
  await window.getByText(text, { exact: true }).first().waitFor({ timeout: 30_000 });
}

export default async function conversationModel({ window, mode, evidenceDir }) {
  const provider = await startStubProvider(replyChunks);
  try {
    await useAsCoordinatorModel(window, provider.url);
    await addSecondModel(window);
    await window.goto(new URL('/app', window.url()).toString());
    await window.getByTestId('chief-composer-block').click({ timeout: 30_000 });
    await send(window, `model pick first ${Date.now() % 100000}`);
    await window.getByText('answered by journey-model').first().waitFor({ timeout: 60_000 });

    const toggle = window.getByTestId('drawer-toggle');
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
      await toggle.click();
    }
    await window.getByTestId('drawer-tab-advanced').click();
    const chip = window.getByTestId('composer-model-chip');
    await chip.waitFor({ timeout: 30_000 });
    assert.match(await chip.innerText(), /journey-model\b/, 'chip did not name the default model');
    await chip.click();
    const picker = window.getByTestId('composer-model-picker');
    await picker.waitFor({ timeout: 15_000 });
    await picker
      .getByTestId('composer-model-option')
      .filter({ hasText: 'journey-model-b' })
      .click();
    await window.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="composer-model-chip"]')
          ?.textContent?.includes('journey-model-b'),
      undefined,
      { timeout: 15_000 },
    );

    await send(window, `model pick second ${Date.now() % 100000}`);
    await window.getByText('answered by journey-model-b').first().waitFor({ timeout: 60_000 });
    assert.equal(turnModels.at(-1), 'journey-model-b', 'the next turn did not run on the pick');
    await window.screenshot({ path: join(evidenceDir, `${mode}-conversation-model.png`) });
  } finally {
    provider.close();
  }
}
