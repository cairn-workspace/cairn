import assert from 'node:assert/strict';
import { join } from 'node:path';
import { startStubProvider, useAsCoordinatorModel } from '../release/coordinator-journey-model.mjs';

const REPORT_NAME = 'a4-journey-report.md';
const REPORT_SENTINEL = 'Zero-mock attachment body.';
const REPORT_BODY = `# A4 Journey Report\n\n${REPORT_SENTINEL}\n`;

export default async function artifactAttachmentPreview({ window, mode, evidenceDir }) {
  const provider = await startStubProvider(() => [
    { id: 'a4-att-1', choices: [{ delta: { content: 'Attachment received.' } }] },
  ]);
  try {
    await useAsCoordinatorModel(window, provider.url);
    await window.goto(new URL('/app', window.url()).toString());

    await window.getByTestId('chief-composer-block').click({ timeout: 30_000 });
    const fileInput = window.locator('[data-testid="chief-composer-block"] input[type="file"]');
    await fileInput.setInputFiles({
      name: REPORT_NAME,
      mimeType: 'text/markdown',
      buffer: Buffer.from(REPORT_BODY, 'utf8'),
    });

    await window.getByTestId('composer-attachments').waitFor({ timeout: 15_000 });
    await window.getByTestId('attachment-pending').waitFor({ state: 'detached', timeout: 15_000 });

    const input = window.getByTestId('chief-composer-input').first();
    await input.click();
    await window.keyboard.type('Inspect the attached report');
    await window.getByTestId('chief-composer-send').click();

    const card = window
      .getByTestId('chief-sent-attachment')
      .filter({ hasText: REPORT_NAME })
      .first();
    await card.waitFor({ timeout: 30_000 });
    await card.getByRole('button', { name: REPORT_NAME, exact: true }).click();

    const panel = window.getByTestId('artifact-panel');
    await panel.waitFor({ timeout: 15_000 });
    const markdown = panel.getByTestId('artifact-markdown');
    await markdown.waitFor({ timeout: 15_000 });
    assert.ok(
      (await markdown.innerText()).includes(REPORT_SENTINEL),
      'artifact markdown must render uploaded file body',
    );

    await window.getByTestId('artifact-close').click();
    await panel.waitFor({ state: 'detached', timeout: 15_000 });

    await window.reload();
    const reloadedCard = window
      .getByTestId('chief-sent-attachment')
      .filter({ hasText: REPORT_NAME })
      .first();
    await reloadedCard.waitFor({ timeout: 30_000 });
    await reloadedCard.getByRole('button', { name: REPORT_NAME, exact: true }).click();

    await panel.waitFor({ timeout: 15_000 });
    await markdown.waitFor({ timeout: 15_000 });
    assert.ok(
      (await markdown.innerText()).includes(REPORT_SENTINEL),
      'reloaded artifact markdown must render persisted attachment body',
    );

    await window.screenshot({
      path: join(evidenceDir, `${mode}-artifact-attachment-preview.png`),
    });
    await window.getByTestId('artifact-close').click();
    await panel.waitFor({ state: 'detached', timeout: 15_000 });
  } finally {
    provider.close();
  }
}
