import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  InputImage,
  InstallationSnapshot,
  McpServer,
  PromptOptions,
  RawEvent,
} from '@botiverse/oar';
import { describe, expect, it, vi } from 'vitest';
import {
  type OarRuntimeClient,
  type OarRuntimeSession,
  runOarWorkerSession,
} from '../src/engine/adapter.js';
import { startHttpHostToolsBridge, supportsHttpMcpHostTools } from '../src/mcp/mcp.js';

function createFakeSession(opts: {
  id: string;
  capabilities?: { readonly images?: boolean };
  onPrompt?: (input: string, options?: PromptOptions) => void;
}): OarRuntimeSession {
  let listener: ((record: RawEvent) => void) | undefined;
  return {
    id: opts.id,
    ...(opts.capabilities !== undefined ? { capabilities: opts.capabilities } : {}),
    rawEvents(observer) {
      listener = observer;
      return () => {
        listener = undefined;
      };
    },
    async prompt(input, options) {
      opts.onPrompt?.(input, options);
      queueMicrotask(() => {
        listener?.({
          kind: 'frame',
          seq: 0,
          receivedAt: Date.now(),
          sessionId: opts.id,
          agentPath: [],
          body: {
            type: 'assistant',
            native: null,
            events: [
              { kind: 'text_delta', text: 'ok' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        });
      });
      return { kind: 'accepted' };
    },
    async deliver() {
      return { landed: 'prompted', inputId: 'in-1', result: { kind: 'accepted' } };
    },
    async abort() {
      return { kind: 'accepted' };
    },
    async dispose() {},
  };
}

describe('s156: OAR native serveMcpTools HTTP bridge, native images, and installation diagnostics', () => {
  it('routes HTTP MCP support to claude/codex/opencode/pi and keeps antigravity/cursor on stdio', () => {
    expect(supportsHttpMcpHostTools('claude')).toBe(true);
    expect(supportsHttpMcpHostTools('codex')).toBe(true);
    expect(supportsHttpMcpHostTools('opencode')).toBe(true);
    expect(supportsHttpMcpHostTools('pi')).toBe(true);
    expect(supportsHttpMcpHostTools('antigravity')).toBe(false);
    expect(supportsHttpMcpHostTools('cursor')).toBe(false);
  });

  it('startHttpHostToolsBridge serves a loopback HTTP MCP server via @botiverse/oar/mcp', async () => {
    const bridge = await startHttpHostToolsBridge({
      serverName: 'cairn_test',
      tools: [
        {
          name: 'ping',
          description: 'Echoes a message',
          inputSchema: {
            type: 'object',
            properties: { msg: { type: 'string' } },
            required: ['msg'],
          },
          annotations: { readOnlyHint: true },
          invoke: async (args) => ({ echoed: args.msg }),
        },
      ],
    });
    try {
      expect(bridge.server).toMatchObject({
        name: 'cairn_test',
        type: 'http',
      });
      const httpServer = bridge.server as Extract<McpServer, { readonly type: 'http' }>;
      expect(httpServer.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);
      expect(httpServer.headers?.authorization ?? httpServer.headers?.Authorization).toMatch(
        /^Bearer /,
      );
    } finally {
      await bridge.close();
    }
  });

  it('runOarWorkerSession uses HTTP MCP bridge for claude and stdio bridge for cursor/antigravity', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cairn-s156-'));
    try {
      const seenClaudeServers: McpServer[][] = [];
      const claudeClient: OarRuntimeClient = {
        async probeInstallation(): Promise<InstallationSnapshot> {
          return {
            kind: 'available',
            via: 'executable',
            command: '/bin/claude',
            version: '2.0.0',
          };
        },
        async openSession(_inst, options) {
          seenClaudeServers.push([...(options.mcpServers ?? [])]);
          return createFakeSession({ id: 'claude-sess-1' });
        },
      };
      const claudeRes = await runOarWorkerSession(
        {
          sessionId: 'sess-claude',
          runEpoch: 1,
          runtime: 'claude',
          cwd: tmpDir,
          prompt: 'hello',
        },
        {
          createClient: () => claudeClient,
          append: async (batch) => ({
            sessionId: batch.sessionId,
            runEpoch: batch.runEpoch,
            accepted: batch.records.length,
            duplicates: 0,
            lastGlobalSeq: batch.records.length,
          }),
          reportStatus: async () => ({}),
          hostToolsBridge: {
            directory: tmpDir,
            runnerCommand: 'cairn',
            tools: [
              {
                name: 'echo_tool',
                inputSchema: { type: 'object', properties: {} },
                invoke: async () => 'ok',
              },
            ],
          },
        },
      );
      expect(claudeRes.status).toBe('completed');
      expect(seenClaudeServers[0]?.some((s) => 'type' in s && s.type === 'http')).toBe(true);

      const seenAgyServers: McpServer[][] = [];
      const agyClient: OarRuntimeClient = {
        async probeInstallation(): Promise<InstallationSnapshot> {
          return {
            kind: 'available',
            via: 'executable',
            command: '/bin/agy',
            version: '1.0.0',
          };
        },
        async openSession(_inst, options) {
          seenAgyServers.push([...(options.mcpServers ?? [])]);
          return createFakeSession({ id: 'agy-sess-1' });
        },
      };
      const agyRes = await runOarWorkerSession(
        {
          sessionId: 'sess-cursor',
          runEpoch: 1,
          runtime: 'cursor',
          cwd: tmpDir,
          prompt: 'hello',
        },
        {
          createClient: () => agyClient,
          append: async (batch) => ({
            sessionId: batch.sessionId,
            runEpoch: batch.runEpoch,
            accepted: batch.records.length,
            duplicates: 0,
            lastGlobalSeq: batch.records.length,
          }),
          reportStatus: async () => ({}),
          hostToolsBridge: {
            directory: tmpDir,
            runnerCommand: 'cairn',
            tools: [
              {
                name: 'echo_tool',
                inputSchema: { type: 'object', properties: {} },
                invoke: async () => 'ok',
              },
            ],
          },
        },
      );
      expect(agyRes.status).toBe('completed');
      expect(seenAgyServers[0]?.some((s) => 'command' in s && s.command === 'cairn')).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('passes native promptImages only when session.capabilities.images !== false', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cairn-s156-img-'));
    try {
      const sampleImage: InputImage = {
        path: join(tmpDir, 'diagram.png'),
        mediaType: 'image/png',
      };

      const supportedPromptSpy = vi.fn();
      const supportedClient: OarRuntimeClient = {
        async probeInstallation(): Promise<InstallationSnapshot> {
          return {
            kind: 'available',
            via: 'executable',
            command: '/bin/claude',
            version: '2.0.0',
          };
        },
        async openSession() {
          return createFakeSession({
            id: 'img-ok',
            capabilities: { images: true },
            onPrompt: supportedPromptSpy,
          });
        },
      };
      await runOarWorkerSession(
        {
          sessionId: 'sess-img-ok',
          runEpoch: 1,
          runtime: 'claude',
          cwd: tmpDir,
          prompt: 'inspect image',
          promptImages: [sampleImage],
        },
        {
          createClient: () => supportedClient,
          append: async (batch) => ({
            sessionId: batch.sessionId,
            runEpoch: batch.runEpoch,
            accepted: batch.records.length,
            duplicates: 0,
            lastGlobalSeq: batch.records.length,
          }),
          reportStatus: async () => ({}),
        },
      );
      expect(supportedPromptSpy).toHaveBeenCalledWith('inspect image', {
        images: [sampleImage],
      });

      const unsupportedPromptSpy = vi.fn();
      const unsupportedClient: OarRuntimeClient = {
        async probeInstallation(): Promise<InstallationSnapshot> {
          return {
            kind: 'available',
            via: 'executable',
            command: '/bin/codex',
            version: '2.0.0',
          };
        },
        async openSession() {
          return createFakeSession({
            id: 'img-no',
            capabilities: { images: false },
            onPrompt: unsupportedPromptSpy,
          });
        },
      };
      await runOarWorkerSession(
        {
          sessionId: 'sess-img-no',
          runEpoch: 1,
          runtime: 'codex',
          cwd: tmpDir,
          prompt: 'inspect image',
          promptImages: [sampleImage],
        },
        {
          createClient: () => unsupportedClient,
          append: async (batch) => ({
            sessionId: batch.sessionId,
            runEpoch: batch.runEpoch,
            accepted: batch.records.length,
            duplicates: 0,
            lastGlobalSeq: batch.records.length,
          }),
          reportStatus: async () => ({}),
        },
      );
      expect(unsupportedPromptSpy).toHaveBeenCalledWith('inspect image', undefined);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('surfaces snapshot.reason when installation is unsupported', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cairn-s156-unsup-'));
    try {
      const client: OarRuntimeClient = {
        async probeInstallation(): Promise<InstallationSnapshot> {
          return {
            kind: 'unsupported',
            code: 'version_unsupported',
            via: 'executable',
            command: '/bin/claude',
            reason: 'requires claude >= 2.0.0 (found 1.0.0)',
          };
        },
        async openSession() {
          throw new Error('should not open');
        },
      };
      const result = await runOarWorkerSession(
        {
          sessionId: 'sess-unsup',
          runEpoch: 1,
          runtime: 'claude',
          cwd: tmpDir,
          prompt: 'hello',
        },
        {
          createClient: () => client,
          append: async (batch) => ({
            sessionId: batch.sessionId,
            runEpoch: batch.runEpoch,
            accepted: batch.records.length,
            duplicates: 0,
            lastGlobalSeq: batch.records.length,
          }),
          reportStatus: async () => ({}),
        },
      );
      expect(result.status).toBe('failed');
      expect(result.error).toContain('version_unsupported');
      expect(result.error).toContain('requires claude >= 2.0.0');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
