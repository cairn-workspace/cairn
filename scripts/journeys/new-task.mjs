import assert from 'node:assert/strict';
import { join } from 'node:path';

export default async function newTask({ window, mode, evidenceDir }) {
  const title = `packaged ${mode} ${Date.now() % 100000}`;
  const created = await window.evaluate(async () => {
    const response = await fetch('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'packaged journey' }),
    });
    return { status: response.status, body: await response.text() };
  });
  assert.ok(
    created.status >= 200 && created.status < 300,
    `seed project ${created.status}: ${created.body}`,
  );
  // The drawer has no add field (bdbb65f0f): the task is saved through the todos API, as the Coordinator does, and
  // must show in the packaged app's Details tab under the 接下来 fold.
  const project = JSON.parse(created.body);
  const saved = await window.evaluate(
    async ({ projectId, wanted }) => {
      const response = await fetch(`/api/projects/${projectId}/todos`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: wanted, spec: wanted, start: false }),
      });
      return { status: response.status, body: await response.text() };
    },
    { projectId: project.id, wanted: title },
  );
  assert.ok(saved.status >= 200 && saved.status < 300, `save task ${saved.status}: ${saved.body}`);
  await window.goto(new URL('/app', window.url()).toString());
  await window.getByTestId('home-c').waitFor({ timeout: 15_000 });
  const toggle = window.getByTestId('drawer-toggle');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
    await toggle.click();
  }
  const panel = window.getByRole('complementary', { name: '任务' });
  await panel.waitFor({ timeout: 15_000 });
  await panel.getByTestId('details-fold-next-toggle').click();
  const row = panel.locator('[data-section="up_next"] [data-slot="task-row-title"]', {
    hasText: title,
  });
  await row.waitFor({ timeout: 15_000 });
  const api = await window.evaluate(async (wanted) => {
    const response = await fetch('/api/todos');
    const body = await response.json();
    return {
      status: response.status,
      found: body.some((todo) => todo.title === wanted && todo.phase === 'todo'),
    };
  }, title);
  assert.equal(api.status, 200);
  assert.equal(
    api.found,
    true,
    'GET /api/todos did not contain the task created through the packaged app',
  );
  await window.screenshot({ path: join(evidenceDir, `${mode}-new-task.png`) });
}
