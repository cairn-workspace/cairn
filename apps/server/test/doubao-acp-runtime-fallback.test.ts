import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { listAcpSources } from '../src/accounts/providers/provider-harness-sources.js';
import { machine } from '../src/db/schema.js';
import { bootServer, insertMachine } from './helpers.js';

describe('listAcpSources Doubao runtime fallback (#8203)', () => {
  test('surfaces Doubao models from capabilities.runtimes when ACP initialize timed out', async () => {
    const s = await bootServer();
    try {
      const machineId = insertMachine(s);
      s.db
        .update(machine)
        .set({
          capabilities: {
            mcpServers: [],
            skills: [],
            acp: {
              agents: [
                {
                  id: 'doubao',
                  name: 'Doubao',
                  status: 'unavailable',
                  error: 'the ACP agent did not answer initialize within 15000ms',
                },
              ],
            },
            runtimes: [
              {
                runtime: 'doubao',
                installState: 'available',
                authState: 'logged_in',
                version: '2.42.1',
                installable: true,
                probedAt: 1_750_000_000_000,
                models: [{ id: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash' }],
              },
            ],
          },
        })
        .where(eq(machine.id, machineId))
        .run();

      const sources = listAcpSources(s.db, s.team.id);
      expect(sources).toHaveLength(1);
      expect(sources[0]?.provider).toBe('acp:doubao');
      expect(sources[0]?.models.map((item) => item.id)).toEqual([
        'person-deepseek-v4-1-flash-261017',
      ]);
    } finally {
      await s.dispose();
    }
  });
});
