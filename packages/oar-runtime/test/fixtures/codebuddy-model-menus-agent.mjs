#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const MENUS = {
  hy4flash: ['high', 'enabled'],
  'glm-5.4': ['low', 'high', 'max', 'enabled'],
  'step-5': ['low', 'medium', 'high', 'enabled'],
  'switch-only': ['enabled', 'disabled'],
};
const callsFile = process.env.FAKE_CODEBUDDY_CALLS_FILE;
let model = 'hy4flash';
let level = 'enabled';

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const configOptions = () => [
  {
    id: 'model',
    category: 'model',
    type: 'select',
    currentValue: model,
    options: Object.keys(MENUS).map((value) => ({ value, name: value })),
  },
  {
    id: 'thought_level',
    category: 'thought_level',
    type: 'select',
    currentValue: level,
    options: MENUS[model].map((value) => ({ value, name: value })),
  },
];

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.method === undefined) return;
  if (callsFile !== undefined) appendFileSync(callsFile, `${JSON.stringify(message.params ?? {})}\n`);
  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: { protocolVersion: 1, agentInfo: { name: 'codebuddy', version: '2.190.0' }, agentCapabilities: {}, authMethods: [] },
    });
  } else if (message.method === 'session/new') {
    send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'menu-session', configOptions: configOptions() } });
  } else if (message.method === 'session/set_config_option') {
    const { configId, value } = message.params;
    if (configId === 'model') {
      model = value;
      level = 'enabled';
    } else if (configId === 'thought_level') {
      level = value;
    }
    send({ jsonrpc: '2.0', id: message.id, result: { configOptions: configOptions() } });
  } else if (message.id !== undefined) {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } });
  }
});
process.stdin.resume();
