import { eq } from 'drizzle-orm';
import { afterEach, expect, test } from 'vitest';
import { machine as machineTable } from '../src/db/schema.js';
import { machineRowDisplayName } from '../src/services/machines/machine-display.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

test('a runner is named by its computer name everywhere the owner or the Coordinator reads a machine name', () => {
  const s = bootServer();
  servers.push(s);
  const id = insertMachine(s, { name: 'Ians-Mac-mini.local' });
  s.db
    .update(machineTable)
    .set({
      capabilities: {
        mcpServers: [],
        skills: [],
        hostname: 'Ians-Mac-mini.local',
        computerName: 'Ian’s Mac mini',
      },
    })
    .where(eq(machineTable.id, id))
    .run();
  const row = s.db.select().from(machineTable).where(eq(machineTable.id, id)).get();
  expect(row).toBeDefined();
  if (row === undefined) return;
  expect(machineRowDisplayName(row)).toBe('Ian’s Mac mini');
});

test('an owner-set runner name beats the computer name, and a runner without one keeps its name', () => {
  expect(
    machineRowDisplayName({
      name: 'Build box',
      capabilities: {
        mcpServers: [],
        skills: [],
        hostname: 'Ians-Mac-mini.local',
        computerName: 'Ian’s Mac mini',
      },
    }),
  ).toBe('Build box');
  expect(machineRowDisplayName({ name: 'tw-dev', capabilities: null })).toBe('tw-dev');
});
