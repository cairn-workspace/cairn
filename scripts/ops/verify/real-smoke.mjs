import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { smokeCommand } from '../../../apps/daemon/src/backend/smoke-command.mjs';

export function runSmoke({ env = process.env, run = smokeCommand, now = () => new Date() } = {}) {
  if (env.CI && !['false', '0'].includes(env.CI)) throw new Error('Real smoke must not run in CI');
  const stateDir = env.CAIRN_HOME ?? join(homedir(), '.cairn');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const model = env.CAIRN_SMOKE_MODEL ?? 'sonnet';
  const record = { ok: false, at: now().toISOString(), model };
  const file = join(stateDir, 'smoke.json');
  const save = () => {
    const temporary = `${file}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    renameSync(temporary, file);
  };
  save();
  const sandbox = mkdtempSync(join(tmpdir(), 'cairn-real-smoke-'));
  let failure;
  try {
    chmodSync(sandbox, 0o755);
    run(['git', 'init', '--quiet', sandbox], { env });
    writeFileSync(join(sandbox, 'SMOKE.txt'), 'CAIRN_SMOKE_OK\n');
    const argv = [
      'claude',
      'Read SMOKE.txt and reply with only its contents.',
      '--print',
      '--output-format',
      'json',
      '--model',
      model,
      '--max-turns',
      '2',
      '--setting-sources',
      '',
      '--settings',
      '{"disableAllHooks":true}',
      '--disable-slash-commands',
      '--no-session-persistence',
      '--tools',
      'Read',
      '--allowedTools',
      'Read',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
    ];
    const output = run(argv, { cwd: sandbox, env });
    const response = JSON.parse(output);
    if (
      response.type !== 'result' ||
      response.subtype !== 'success' ||
      response.is_error !== false ||
      response.result?.trim() !== 'CAIRN_SMOKE_OK'
    )
      throw new Error('Real Claude Code smoke did not complete');
    const models = Object.keys(response.modelUsage ?? {});
    if (models.length !== 1) throw new Error('Real Claude Code smoke did not identify its model');
    record.model = models[0];
    record.ok = true;
  } catch (error) {
    failure = error;
  }
  try {
    rmSync(sandbox, { recursive: true, force: true });
  } catch (error) {
    record.ok = false;
    failure ??= error;
  }
  record.at = now().toISOString();
  save();
  if (failure !== undefined) throw failure;
  return record;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try {
    const record = runSmoke();
    console.log(JSON.stringify(record));
  } catch (error) {
    console.error(`Real smoke incomplete: ${error instanceof Error ? error.message : 'unknown'}`);
    process.exitCode = 1;
  }
}
