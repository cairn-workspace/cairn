import { describe, expect, test } from 'vitest';
import {
  CLAUDE_TOOL_SEARCH_MODE,
  DEFAULT_OAR_RETAINED_BYTES,
  oarWorkerSessionOptions,
} from '../src/engine/session-options.js';

describe('oarWorkerSessionOptions', () => {
  test('always tombstones OLDPWD and PWD so worker shells never inherit runner launch directories', () => {
    const opts = oarWorkerSessionOptions({ cwd: '/tmp/worktree-a', runtime: 'pi' }, undefined);
    expect(opts.cwd).toBe('/tmp/worktree-a');
    expect(opts.env?.OLDPWD).toBeNull();
    expect(opts.env?.PWD).toBeNull();
  });

  test('sets ENABLE_TOOL_SEARCH only for claude runtime', () => {
    const claudeOpts = oarWorkerSessionOptions(
      { cwd: '/tmp/worktree-claude', runtime: 'claude' },
      undefined,
    );
    expect(claudeOpts.env?.ENABLE_TOOL_SEARCH).toBe(CLAUDE_TOOL_SEARCH_MODE);

    const codexOpts = oarWorkerSessionOptions(
      { cwd: '/tmp/worktree-codex', runtime: 'codex' },
      undefined,
    );
    expect(codexOpts.env?.ENABLE_TOOL_SEARCH).toBeUndefined();
  });

  test('applies safe defaults and omits optional fields when unset', () => {
    const opts = oarWorkerSessionOptions({ cwd: '/tmp/defaults' }, undefined);
    expect(opts.endTurnProcessesOnAbort).toBe(true);
    expect(opts.nativeMemoryDefault).toBe('off');
    expect(opts.sessionLogUpload).toBe('off');
    expect(opts.modelRequests).toBe('latest');
    expect(opts.userQuestions).toBe('host');
    expect(opts.retainedBytes).toBe(DEFAULT_OAR_RETAINED_BYTES);

    expect('mcpServers' in opts).toBe(false);
    expect('appendSystemPrompt' in opts).toBe(false);
    expect('model' in opts).toBe(false);
    expect('effort' in opts).toBe(false);
    expect('disallowedTools' in opts).toBe(false);
    expect('userConfiguration' in opts).toBe(false);
    expect('name' in opts).toBe(false);
    expect('resume' in opts).toBe(false);
    expect('fork' in opts).toBe(false);
    expect('telemetry' in opts).toBe(false);
  });

  test('allows disabling boolean and string-literal defaults explicitly with false or non-positive retainedBytes', () => {
    const opts = oarWorkerSessionOptions(
      {
        cwd: '/tmp/opt-out',
        endTurnProcessesOnAbort: false,
        nativeMemoryDefault: false,
        sessionLogUpload: false,
        modelRequests: false,
        userQuestions: false,
        retainedBytes: 0,
        name: '   ',
        resume: '  \t ',
        disallowedTools: [],
      },
      [],
    );
    expect('endTurnProcessesOnAbort' in opts).toBe(false);
    expect('nativeMemoryDefault' in opts).toBe(false);
    expect('sessionLogUpload' in opts).toBe(false);
    expect('modelRequests' in opts).toBe(false);
    expect('userQuestions' in opts).toBe(false);
    expect('retainedBytes' in opts).toBe(false);
    expect('name' in opts).toBe(false);
    expect('resume' in opts).toBe(false);
    expect('disallowedTools' in opts).toBe(false);
    expect('mcpServers' in opts).toBe(false);
  });

  test('forwards explicit prompt, model, effort, tools, config, naming, resume, fork, retention, mcpServers, and telemetry', () => {
    const onOpenStep = () => {};
    const disallowed = ['bash', 'write'];
    const fork = { through: 'anchor-turn-2' };
    const userConfiguration = 'exclude' as const;
    const mcpServers = [{ name: 'cairn', command: 'node', args: ['bridge.mjs'] }];

    const opts = oarWorkerSessionOptions(
      {
        cwd: '/tmp/full',
        appendSystemPrompt: 'extra project context',
        model: 'swe-2-high',
        effort: 'high',
        disallowedTools: disallowed,
        userConfiguration,
        name: '  Investigate bug  ',
        resume: '  sess-123  ',
        fork,
        retainedBytes: 4096,
        onOpenStep,
      },
      mcpServers,
    );

    expect(opts.mcpServers).toEqual(mcpServers);
    expect(opts.appendSystemPrompt).toBe('extra project context');
    expect(opts.model).toBe('swe-2-high');
    expect(opts.effort).toBe('high');
    expect(opts.disallowedTools).toEqual(['bash', 'write']);
    expect(opts.disallowedTools).not.toBe(disallowed);
    expect(opts.userConfiguration).toBe(userConfiguration);
    expect(opts.name).toBe('Investigate bug');
    expect(opts.resume).toBe('sess-123');
    expect(opts.fork).toBe(fork);
    expect(opts.retainedBytes).toBe(4096);
    expect(opts.telemetry).toEqual({ onOpenStep });
  });

  test('prefers ownedPromptGuidance over appendSystemPrompt when provided', () => {
    const opts = oarWorkerSessionOptions(
      {
        cwd: '/tmp/ws',
        appendSystemPrompt: 'base context',
        ownedPromptGuidance: 'base context\n\nUse Cairn outputs.',
      },
      undefined,
    );
    expect(opts.appendSystemPrompt).toBe('base context\n\nUse Cairn outputs.');
  });
});
