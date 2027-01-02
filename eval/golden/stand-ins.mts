import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const AGENT = join(import.meta.dirname, 'stand-in-agent.mjs');

/** The rules of `stand-in-agent.mjs`. */
export interface StandInRule {
  match?: string;
  say?: string;
  fail?: string;
  hold?: true;
  calls?: Array<{ tool: string; input: Record<string, unknown> }>;
}

export interface StandInAgent {
  /** The provider is `acp:<id>`. `doubao` takes the place of the real Doubao CLI, signed in. */
  id: string;
  models: Array<{ id: string; name: string }>;
  rules?: StandInRule[];
}

export interface StandInPrompt {
  at: number;
  sessionId: string;
  model: string;
  text: string;
}

/** Agents that use no model, so the tasks of a case start, fail and wait at no cost. */
export class StandIns {
  private dir = '';
  constructor(private readonly agents: readonly StandInAgent[]) {}

  install(dirs: { root: string; home: string; agentConfigDirs: readonly string[] }): void {
    this.dir = join(dirs.root, 'stand-ins');
    mkdirSync(this.dir);
    for (const agent of this.agents) this.setRules(agent.id, agent.rules ?? []);
    const args = (id: string) => [AGENT, id, this.dir];
    const config = {
      agents: this.agents
        .filter(({ id }) => id !== 'doubao')
        .map(({ id }) => ({ id, name: id, command: process.execPath, args: args(id) })),
    };
    for (const configDir of dirs.agentConfigDirs) {
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, 'acp.json'), JSON.stringify(config));
    }
    if (this.agents.some(({ id }) => id === 'doubao')) {
      const command = join(dirs.home, '.local/bin/doubao');
      if (existsSync(command)) {
        throw new Error('this case needs a stand-in for Doubao, so run it with another EVAL_PROVIDER');
      }
      mkdirSync(join(dirs.home, '.local/bin'), { recursive: true });
      const quoted = [process.execPath, ...args('doubao')].map((part) => `'${part}'`).join(' ');
      writeFileSync(command, `#!/bin/sh\nexec ${quoted} "$@"\n`);
      chmodSync(command, 0o755);
    }
  }

  setRules(id: string, rules: readonly StandInRule[]): void {
    const models = this.agents.find((agent) => agent.id === id)?.models;
    writeFileSync(join(this.dir, `${id}.json`), JSON.stringify({ models, rules }));
  }

  promptsSince(id: string, since: number): StandInPrompt[] {
    const log = join(this.dir, `${id}.jsonl`);
    if (!existsSync(log)) return [];
    return readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as StandInPrompt & { called?: string })
      .filter((entry) => entry.called === undefined && entry.at >= since);
  }
}
