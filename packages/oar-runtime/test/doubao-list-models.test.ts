import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { createDoubaoRuntime } from '../src/harnesses/doubao-runtime.js';

describe('doubaoRuntime.listModels (#8203)', () => {
  test('lists models directly via doubao model list --json without ACP initialize', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'doubao-models-'));
    try {
      const bin = join(dir, 'doubao');
      writeFileSync(
        bin,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'model' && args[1] === 'list' && args[2] === '--json') {
  process.stdout.write(JSON.stringify({
    result: {
      type: 'model_list',
      models: [
        { id: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash', efforts: ['low', 'medium', 'high'], default_effort: 'medium' },
        { id: 'doubao-seed-2-0-pro', name: 'Doubao Seed 2.0 Pro' }
      ]
    }
  }));
  process.exit(0);
}
process.stderr.write('unexpected args: ' + args.join(' '));
process.exit(2);
`,
      );
      chmodSync(bin, 0o755);
      const rt = createDoubaoRuntime({ env: { ...process.env } });
      const res = await rt.listModels(
        { kind: 'available', via: 'executable', command: bin, version: '2.42.1' },
        { timeoutMs: 5_000 },
      );
      expect(res.kind).toBe('ok');
      if (res.kind !== 'ok') return;
      expect(res.models.map((m) => m.id)).toEqual([
        'person-deepseek-v4-1-flash-261017',
        'doubao-seed-2-0-pro',
      ]);
      expect(res.models[0]?.displayName).toBe('DeepSeek V4.1 Flash');
      expect(res.models[0]?.effortLevels).toEqual(['low', 'medium', 'high']);
      expect(res.models[0]?.defaultEffort).toBe('medium');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
