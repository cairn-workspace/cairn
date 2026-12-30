import { describe, expect, it } from 'vitest';
import { ACP_RPC_ERROR_CODE, AcpRequestRejectError } from '../src/harnesses/acp/process.js';
import {
  isSessionMissingRpcError,
  mergeAgentEnv,
  messageOf,
  serializeAcpMcpServers,
  toPromptContentBlocks,
} from '../src/harnesses/acp/wire-helpers.js';

describe('acp wire-helpers', () => {
  it('merges agent and session env while preserving null unset tombstones', () => {
    const merged = mergeAgentEnv({ A: '1', B: '2' }, { B: null, C: '3' });
    expect(merged).toEqual({ A: '1', B: null, C: '3' });
    expect(mergeAgentEnv(undefined, undefined)).toBeUndefined();
  });

  it('serializes stdio and http MCP servers and rejects reserved or duplicate names', () => {
    const servers = serializeAcpMcpServers(
      [
        {
          name: 'stdioSrv',
          command: 'node',
          args: ['s.js'],
          env: { FOO: 'bar' },
        },
        {
          name: 'httpSrv',
          type: 'http',
          url: 'http://127.0.0.1:9999/mcp',
          headers: { 'x-k': 'v' },
        },
      ],
      true,
    );
    expect(servers).toHaveLength(2);
    expect(servers[0]).toMatchObject({ name: 'stdioSrv', command: 'node', args: ['s.js'] });
    expect(servers[1]).toMatchObject({
      name: 'httpSrv',
      type: 'http',
      url: 'http://127.0.0.1:9999/mcp',
    });
    expect(() => serializeAcpMcpServers([{ name: '__proto__', command: 'evil' }], true)).toThrow(
      /invalid MCP server name/,
    );
    expect(() =>
      serializeAcpMcpServers(
        [
          { name: 'dup', command: 'a' },
          { name: 'dup', command: 'b' },
        ],
        true,
      ),
    ).toThrow(/duplicate MCP server name/);
  });

  it('classifies missing-session RPC errors and formats prompt blocks', () => {
    expect(
      isSessionMissingRpcError(
        new AcpRequestRejectError({ code: ACP_RPC_ERROR_CODE.methodNotFound, message: 'nope' }),
      ),
    ).toBe(true);
    expect(isSessionMissingRpcError(new Error('session not found'))).toBe(true);
    expect(isSessionMissingRpcError(new Error('other error'))).toBe(false);
    expect(messageOf(new Error('boom'))).toBe('boom');
    expect(messageOf('plain')).toBe('plain');

    const blocks = toPromptContentBlocks('hello', undefined);
    expect(blocks).toEqual([{ type: 'text', text: 'hello' }]);
  });
});
