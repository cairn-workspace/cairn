import assert from 'node:assert/strict';
import { join } from 'node:path';

async function apiJson(window, path, init) {
  const result = await window.evaluate(
    async ({ url, options }) => {
      const response = await fetch(url, {
        ...options,
        headers: { 'content-type': 'application/json', ...(options?.headers ?? {}) },
      });
      return { status: response.status, text: await response.text() };
    },
    { url: path, options: init },
  );
  assert.ok(
    result.status >= 200 && result.status < 300,
    `${init?.method ?? 'GET'} ${path} -> ${result.status}: ${result.text}`,
  );
  return result.text === '' ? null : JSON.parse(result.text);
}

export default async function projectsAndSettings({ window, mode, evidenceDir }) {
  const projects = await apiJson(window, '/api/projects');
  if (Array.isArray(projects) && projects.length === 0) {
    await apiJson(window, '/api/projects', {
      method: 'POST',
      body: JSON.stringify({ name: `a4-baseline-${mode}` }),
    });
  }

  await window.goto(new URL('/app/project/new', window.url()).toString());
  const projectName = `A4 Hosted ${mode}-${Date.now()}`;
  const nameInput = window.locator('#prj-new-name');
  await nameInput.waitFor({ timeout: 15_000 });
  await nameInput.fill(projectName);
  await window.getByRole('button', { name: /^(创建项目|Create project)$/ }).click();
  await window.waitForURL(
    (url) => /^\/app\/project\/([^/?#]+)$/.test(url.pathname) && !url.pathname.endsWith('/new'),
    { timeout: 15_000 },
  );

  const projectMatch = /\/app\/project\/([^/?#]+)$/.exec(new URL(window.url()).pathname);
  assert.ok(projectMatch, `expected /app/project/<id> URL, got ${window.url()}`);
  const projectId = projectMatch[1];

  const settingsMemoryUrl = new URL(
    `/app/project/${projectId}/settings?tab=memory`,
    window.url(),
  ).toString();
  await window.goto(settingsMemoryUrl);
  const instructionsInput = window.getByTestId('project-instructions-input');
  await instructionsInput.waitFor({ timeout: 15_000 });
  const instructionsText = 'A4 real-stack instructions persisted in SQLite';
  await instructionsInput.click();
  await instructionsInput.fill(instructionsText);
  await Promise.all([
    window.waitForResponse(
      (response) =>
        response.request().method() === 'PATCH' &&
        response.url().includes(`/api/projects/${projectId}`) &&
        response.status() >= 200 &&
        response.status() < 300,
      { timeout: 15_000 },
    ),
    window.getByTestId('project-instructions-save').click(),
  ]);

  await window.reload();
  await instructionsInput.waitFor({ timeout: 15_000 });
  assert.equal(await instructionsInput.inputValue(), instructionsText);

  await window.goto(new URL('/app/resources/secrets', window.url()).toString());
  const secretsSettled = window
    .getByTestId('resource-empty')
    .or(window.locator('[data-kind="secret"], [data-kind="env"]').first());
  await secretsSettled.waitFor({ timeout: 15_000 });
  if (await window.getByTestId('resource-empty').isVisible()) {
    await window
      .getByTestId('resource-empty')
      .getByRole('button', { name: /^(添加|Add)$/ })
      .click();
  } else {
    await window.getByTestId('resource-new').click();
  }

  const secretName = `A4_SMOKE_SECRET_${Date.now()}`;
  await window.locator('#dlg-secret-name').waitFor({ timeout: 15_000 });
  await window.locator('#dlg-secret-name').fill(secretName);
  await window.locator('#dlg-secret-value').fill('a4-secret-value');
  await window
    .getByRole('dialog')
    .getByRole('button', { name: /^(添加|Add)$/ })
    .click();

  const secretRow = window
    .locator('[data-kind="secret"], [data-kind="env"]')
    .filter({ hasText: secretName })
    .first();
  await secretRow.waitFor({ timeout: 15_000 });

  await window.reload();
  await window.getByTestId('resource-new').waitFor({ timeout: 15_000 });
  await window
    .locator('[data-kind="secret"], [data-kind="env"]')
    .filter({ hasText: secretName })
    .first()
    .waitFor({ timeout: 15_000 });

  await window
    .locator('[data-kind="secret"], [data-kind="env"]')
    .filter({ hasText: secretName })
    .first()
    .getByTestId('secret-menu')
    .click();
  await window.getByTestId('secret-menu-delete').click();
  await window
    .getByRole('alertdialog')
    .getByRole('button', { name: /^(删除|Delete)$/ })
    .click();
  await window
    .locator('[data-kind="secret"], [data-kind="env"]')
    .filter({ hasText: secretName })
    .waitFor({ state: 'detached', timeout: 15_000 });

  await window.reload();
  await secretsSettled.waitFor({ timeout: 15_000 });
  assert.equal(
    await window
      .locator('[data-kind="secret"], [data-kind="env"]')
      .filter({ hasText: secretName })
      .count(),
    0,
  );

  await window.goto(new URL('/app/resources/machines', window.url()).toString());
  const machinesScroll = window.getByTestId('machines-scroll');
  await machinesScroll.waitFor({ timeout: 15_000 });
  assert.equal(await machinesScroll.isVisible(), true);

  await window.screenshot({ path: join(evidenceDir, `${mode}-projects-and-settings.png`) });
}
