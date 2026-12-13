import assert from 'node:assert/strict';
import { join } from 'node:path';
import { startStubProvider, useAsCoordinatorModel } from '../coordinator-journey-model.mjs';

const REPLY = 'The packaged stub model answered.';
function replyChunks(request) {
  const isTurn = (request.tools?.length ?? 0) > 0;
  const text = {
    choices: [{ index: 0, delta: { role: 'assistant', content: isTurn ? REPLY : '' } }],
  };
  const stop = { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
  const usage = { prompt_tokens: 12_000, completion_tokens: 12, total_tokens: 12_012 };
  return isTurn ? [text, stop, { choices: [], usage }] : [text, stop];
}

export default async function coordinatorChat({ window, mode, evidenceDir }) {
  const provider = await startStubProvider(replyChunks);
  try {
    await useAsCoordinatorModel(window, provider.url);
    const message = `packaged usage ${Date.now() % 100000}`;
    await window.goto(new URL('/app', window.url()).toString());
    await window.getByTestId('chief-composer-block').click({ timeout: 30_000 });
    const input = window.getByTestId('chief-composer-input').first();
    await input.click();
    await window.keyboard.type(message);
    await window.keyboard.press('Enter');
    await window.getByText(message, { exact: true }).first().waitFor({ timeout: 30_000 });
    await window.getByText(REPLY).first().waitFor({ timeout: 60_000 });
    const toggle = window.getByTestId('drawer-toggle');
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
      await toggle.click();
    }
    await window.getByTestId('drawer-tab-advanced').click();
    await window.getByTestId('composer-model-chip').waitFor({ timeout: 30_000 });
    await window.screenshot({ path: join(evidenceDir, `${mode}-coordinator-chat.png`) });
    await window.goto(new URL('/app/usage', window.url()).toString());
    const row = window.getByTestId('usage-conversation').first();
    await row.waitFor({ timeout: 30_000 });
    assert.match(
      await row.innerText(),
      /Coordinator[\s\S]*(12k token|\$\d)/,
      'usage did not show the turn',
    );
    await window.screenshot({ path: join(evidenceDir, `${mode}-coordinator-usage.png`) });
  } finally {
    provider.close();
  }
}
