// A stand-in for an agent CLI, spoken to over ACP. It calls no model: it answers by the rules in
// `<dir>/<name>.json` and appends every prompt it receives to `<dir>/<name>.jsonl`.
//
//   node stand-in-agent.mjs <name> <dir> [the arguments Cairn passes to that CLI]
//
// Rules are read again for each prompt; the first whose `match` is in the prompt applies:
//   { match, say }          answer with a text
//   { match, fail }         refuse the prompt with this error
//   { match, hold: true }   keep working until stopped
//   { match, calls, say }   call these tools of the session's MCP servers, then answer; the entry
//                           '{pictures}' in a list stands for the picture lines of the prompt,
//                           '{picture 2}' for the second one
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const [name, dir, ...cli] = process.argv.slice(2);
const config = () => JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8'));
const log = (entry) => appendFileSync(join(dir, `${name}.jsonl`), `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

/** One stdio MCP server of a session, started for the calls of one answer. */
async function connectTools({ command, args = [], env = [] }) {
  const child = spawn(command, args, {
    env: { ...process.env, ...Object.fromEntries(env.map((pair) => [pair.name, pair.value])) },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const waiting = new Map();
  let nextId = 0;
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  const write = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const request = (method, params) =>
    new Promise((resolve) => {
      nextId += 1;
      waiting.set(nextId, resolve);
      write({ id: nextId, method, params });
    });
  await request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'stand-in', version: '1.0.0' },
  });
  write({ method: 'notifications/initialized' });
  const listed = await request('tools/list', {});
  return {
    tools: (listed.result?.tools ?? []).map((tool) => tool.name),
    call: (tool, input) => request('tools/call', { name: tool, arguments: input }),
    close: () => child.kill(),
  };
}

function withPictures(input, prompt) {
  const pictures = prompt.match(/^!\[[^\]\n]*\]\(attachment:[^)\s]+\)$/gm) ?? [];
  return Object.fromEntries(
    Object.entries(input).map(([key, value]) => [
      key,
      Array.isArray(value) ? value.flatMap((entry) => {
            if (entry === '{pictures}') return pictures;
            const one = /^\{picture (\d)\}$/.exec(entry);
            return one ? pictures.slice(one[1] - 1, one[1]) : [entry];
          }) : value,
    ]),
  );
}

let calledTools = 0;

async function runCalls(calls, { sessionId, servers, prompt }) {
  const connections = [];
  try {
    for (const server of servers) if (server.command) connections.push(await connectTools(server));
    for (const { tool, input: written } of calls) {
      const input = withPictures(written, prompt);
      const toolCallId = `call-${(calledTools += 1)}`;
      const tell = (update) => send({ method: 'session/update', params: { sessionId, update: { toolCallId, ...update } } });
      tell({ sessionUpdate: 'tool_call', title: tool, kind: 'other', status: 'in_progress', rawInput: input });
      const owner = connections.find((connection) => connection.tools.includes(tool));
      const answer = owner ? await owner.call(tool, input) : { error: { message: `no tool ${tool}` } };
      tell({ sessionUpdate: 'tool_call_update', status: owner ? 'completed' : 'failed' });
      log({ called: tool, input, answer: answer.result ?? answer.error });
    }
  } finally {
    for (const connection of connections) connection.close();
  }
}

function serveAcp() {
  const sessions = new Map();
  const holding = new Map();
  let opened = 0;
  const open = (sessionId, params) => {
    const models = config().models;
    sessions.set(sessionId, { model: models[0].id, servers: params.mcpServers ?? [] });
    return {
      sessionId,
      models: {
        currentModelId: models[0].id,
        availableModels: models.map((model) => ({ modelId: model.id, name: model.name })),
      },
    };
  };
  const prompt = async ({ sessionId, prompt: blocks = [] }) => {
    const session = sessions.get(sessionId);
    const text = blocks.map((block) => block.text ?? `[${block.type}]`).join('\n');
    // Cairn asks a Coordinator that used no tool yet to call one, as proof that it can.
    const proof = /^Call the (\w+) tool once/.exec(text)?.[1];
    if (!proof) log({ sessionId, model: session.model, text });
    const rule = proof
      ? { calls: [{ tool: proof, input: {} }], say: 'OK' }
      : (config().rules.find((candidate) => text.includes(candidate.match ?? '')) ?? {});
    if (rule.fail) throw new Error(rule.fail);
    if (rule.hold) {
      await new Promise((resolve) => holding.set(sessionId, resolve));
      return { stopReason: 'cancelled' };
    }
    if (rule.calls) await runCalls(rule.calls, { sessionId, servers: session.servers, prompt: text });
    send({
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: rule.say ?? '做完了。' } },
      },
    });
    return { stopReason: 'end_turn' };
  };
  const handlers = {
    initialize: () => ({
      protocolVersion: 1,
      agentInfo: { name, version: '1.0.0' },
      agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
    }),
    'session/new': (params) => {
      opened += 1;
      return open(`${name}-${process.pid}-${opened}`, params);
    },
    'session/load': (params) => open(params.sessionId, params),
    'session/set_model': ({ sessionId, modelId }) => {
      sessions.get(sessionId).model = modelId;
      return {};
    },
    'session/prompt': prompt,
  };
  createInterface({ input: process.stdin }).on('line', async (line) => {
    if (!line.trim()) return;
    const { id, method, params } = JSON.parse(line);
    if (method === 'session/cancel') {
      holding.get(params.sessionId)?.();
      return;
    }
    if (id === undefined || method === undefined) return;
    const handler = handlers[method];
    if (handler === undefined) {
      send({ id, error: { code: -32601, message: `no method ${method}` } });
      return;
    }
    try {
      send({ id, result: await handler(params ?? {}) });
    } catch (error) {
      send({ id, error: { code: -32000, message: error.message } });
    }
  });
}

// The few commands Cairn asks the Doubao CLI, and `acp serve`.
const asked = cli.join(' ');
if (asked === '--version') console.log(`${name} 1.4.0`);
else if (asked.startsWith('auth status')) console.log('用户 ID：10001');
else if (asked === 'model list --json') {
  console.log(JSON.stringify({ result: { type: 'model_list', models: config().models } }));
} else serveAcp();
