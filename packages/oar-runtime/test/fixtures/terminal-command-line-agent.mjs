#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const resultFile = process.env.FAKE_TERMINAL_RESULT_FILE;
const commandLine = process.env.FAKE_TERMINAL_COMMAND_LINE;
let counter = 0;
const pending = new Map();

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const request = (method, params) =>
  new Promise((resolve) => {
    counter += 1;
    const id = `agent-${counter}`;
    pending.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });

async function runTurn(sessionId) {
  const created = await request('terminal/create', { sessionId, command: commandLine });
  if (created.error) {
    writeFileSync(resultFile, JSON.stringify({ error: created.error.message }));
    return;
  }
  const terminalId = created.result.terminalId;
  const exit = await request('terminal/wait_for_exit', { sessionId, terminalId });
  const output = await request('terminal/output', { sessionId, terminalId });
  writeFileSync(
    resultFile,
    JSON.stringify({ exit: exit.result?.exitCode ?? null, output: output.result?.output ?? null }),
  );
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.id !== undefined && message.method === undefined) {
    const resolve = pending.get(message.id);
    pending.delete(message.id);
    resolve?.(message);
    return;
  }
  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: { protocolVersion: 1, agentInfo: { name: 'codebuddy', version: '2.190.0' }, agentCapabilities: {}, authMethods: [] },
    });
  } else if (message.method === 'session/new') {
    send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'fake-session-1' } });
  } else if (message.method === 'session/prompt') {
    runTurn(message.params.sessionId).then(() =>
      send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } }),
    );
  } else if (message.id !== undefined) {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } });
  }
});
process.stdin.resume();
