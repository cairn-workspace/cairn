import { afterEach, expect, test } from 'vitest';
import { bootServer, insertMachine } from './helpers.js';

const OWNER_TOKEN = 'owner-token-refresh';
const ownerHeaders = { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

test('opening the add-account dialog asks every connected runner to look for logins again', async () => {
  const s = bootServer({ authToken: OWNER_TOKEN });
  disposables.push(() => s.dispose());
  const connected = insertMachine(s, { name: 'mac-mini' });
  insertMachine(s, { name: 'offline-box' });
  const frames: Array<{ type: string }> = [];
  disposables.push(
    s.machineHub.subscribeMachine(s.team.id, connected, (frame) => {
      frames.push({ ...frame });
    }),
  );

  const res = await s.app.request(`/api/teams/${s.team.id}/account-logins/refresh`, {
    method: 'POST',
    headers: ownerHeaders,
  });

  expect(res.status).toBe(202);
  expect(await res.json()).toEqual({ asked: 1 });
  expect(frames.filter((frame) => frame.type === 'machine.accounts.refresh')).toHaveLength(1);
});
