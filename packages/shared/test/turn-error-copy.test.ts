import { describe, expect, it } from 'vitest';
import {
  messageWaits,
  runtimeUpdatePlain,
  turnErrorCopy,
} from '../src/protocol/turn-error-copy.js';

describe('messageWaits and runtimeUpdatePlain', () => {
  it('checks non-empty messages and parses runtime update strings', () => {
    expect(messageWaits({ message: '' })).toBe(false);
    expect(messageWaits({ message: 'x' })).toBe(true);
    expect(runtimeUpdatePlain('plain error')).toBeNull();

    expect(
      runtimeUpdatePlain(
        'Claude Code 1.2.3 does not support this model; version 2.0.0 or newer is required',
      ),
    ).toEqual({
      key: 'Cairn 自带的 {runtime} {current} 太旧，这个模型需要 {required} 或更新的版本',
      vars: { runtime: 'Claude Code', current: '1.2.3', required: '2.0.0' },
    });

    expect(runtimeUpdatePlain('version 3.1.0 or newer is required')).toEqual({
      key: '这个模型需要 {runtime} {required} 或更新的版本',
      vars: { runtime: 'Claude Code', current: '', required: '3.1.0' },
    });
  });
});

describe('turnErrorCopy', () => {
  it('handles sign-in, install, workspace-wait, and timeout branches', () => {
    const s1 = turnErrorCopy(
      {
        message: 'pending',
        failureCode: 'signed_out',
        model: 'm1',
        block: { vendor: 'claude', machineName: 'mac-mini' },
      },
      true,
    );
    expect(s1.kind).toBe('sign-in');
    expect(s1.title).toContain('{model}');
    expect(s1.why).toContain('自动发出');
    expect(s1.actions).toEqual(['sign-in', 'settings']);
    expect(s1.vars.machine).toBe('mac-mini');
    expect(s1.vars.vendor).toBe('Claude');

    const s2 = turnErrorCopy({ message: '', failureCode: 'signed_out' }, false);
    expect(s2.title).toContain('Coordinator');
    expect(s2.why).toContain('就能用');
    expect(s2.vars.vendor).toBe('');

    const i1 = turnErrorCopy({ message: 'p', failureCode: 'not_installed', model: 'm1' }, false);
    expect(i1.kind).toBe('install');
    expect(i1.title).toContain('{model}');
    expect(i1.why).toContain('自动发出');
    expect(i1.actions).toEqual(['install', 'settings']);
    expect(turnErrorCopy({ message: '', failureCode: 'not_installed' }, false).why).toContain(
      '就能用',
    );

    expect(
      turnErrorCopy({ message: 'b', failureCode: 'workspace_busy', waitMs: 200 }, false).vars
        .seconds,
    ).toBe('1');
    expect(turnErrorCopy({ message: 'b', failureCode: 'workspace_busy' }, false).vars.seconds).toBe(
      '60',
    );

    expect(
      turnErrorCopy({ message: 'timeout', elapsedMs: 30_000 }, false, 'coordinator').why,
    ).toContain('Coordinator');
    expect(
      turnErrorCopy({ message: 'ETIMEDOUT', elapsedMs: 59_999 }, false, 'worker').why,
    ).toContain('这个任务');
    const tNamed = turnErrorCopy(
      { message: 'timeout', elapsedMs: 120_000, provider: 'A', model: 'm' },
      false,
      'coordinator',
    );
    expect(tNamed.vars.minutes).toBe('2');
    expect(tNamed.why).toContain('{model}（{provider}）{minutes}');
    expect(
      turnErrorCopy(
        { message: 'timeout', elapsedMs: 120_000, provider: 'A', model: 'm' },
        false,
        'worker',
      ).why,
    ).toContain('这个任务');
    expect(
      turnErrorCopy({ message: 'timeout', elapsedMs: 60_000 }, false, 'coordinator').why,
    ).toContain('模型 {minutes}');
    expect(turnErrorCopy({ message: 'timeout', elapsedMs: 60_000 }, false, 'worker').why).toContain(
      '这个任务',
    );
  });

  it('handles connect, key, quota, busy, model, context, provider, and no-model', () => {
    expect(turnErrorCopy({ message: 'ECONNREFUSED', provider: 'P' }, true).why).toContain(
      '本地网络',
    );
    expect(turnErrorCopy({ message: 'ECONNREFUSED', provider: 'P' }, false).why).not.toContain(
      '本地网络',
    );
    expect(turnErrorCopy({ message: 'ECONNREFUSED' }, true).why).not.toContain('{provider}');
    expect(turnErrorCopy({ message: 'ECONNREFUSED' }, false).why).not.toContain('本地网络');

    expect(turnErrorCopy({ message: '401 unauthorized', provider: 'P' }, false).title).toContain(
      '{provider}',
    );
    expect(turnErrorCopy({ message: '401 unauthorized' }, false).title).not.toContain('{provider}');

    expect(
      turnErrorCopy({ message: 'insufficient_quota', provider: 'P' }, false, 'worker').why,
    ).toContain('这个任务');
    expect(turnErrorCopy({ message: 'insufficient_quota' }, false, 'coordinator').why).toContain(
      'Coordinator',
    );

    expect(
      turnErrorCopy({ message: '429 rate limit', provider: 'P' }, false, 'worker').why,
    ).toContain('这个任务');
    expect(turnErrorCopy({ message: '429 rate limit' }, false, 'coordinator').why).toContain(
      'Coordinator',
    );

    expect(
      turnErrorCopy({ message: 'model_not_found', model: 'm' }, false, 'worker').title,
    ).toContain('{model}');
    expect(turnErrorCopy({ message: 'model_not_found' }, false, 'coordinator').title).not.toContain(
      '{model}',
    );

    expect(turnErrorCopy({ message: 'context_length_exceeded' }, false).actions).toEqual([
      'swap',
      'retry',
    ]);

    expect(turnErrorCopy({ message: 'model_error', provider: 'P' }, false, 'worker').why).toContain(
      '这个任务',
    );
    expect(turnErrorCopy({ message: 'model_error' }, false, 'coordinator').why).toContain(
      'Coordinator',
    );

    expect(turnErrorCopy({ message: 'no_model' }, false, 'worker').title).toContain('当前任务');
    expect(turnErrorCopy({ message: 'no_model' }, false, 'coordinator').title).toContain(
      'Coordinator',
    );
  });

  it('handles runtime-no-model, mcp-startup, interrupted, runtime-update, turn-limit, disk, unknown', () => {
    expect(
      turnErrorCopy({ message: 'did not advertise model configuration' }, false, 'worker').why,
    ).toContain('这个任务');
    expect(
      turnErrorCopy({ message: 'did not advertise model configuration' }, false, 'coordinator').why,
    ).toContain('Coordinator');
    expect(turnErrorCopy({ message: 'mcp server startup failed' }, false).actions).toEqual([
      'retry',
    ]);
    expect(turnErrorCopy({ message: 'stream disconnected' }, false).actions).toEqual(['retry']);

    const upd = turnErrorCopy(
      {
        message:
          'Claude Code 1.0.0 does not support this model; version 2.1.0 or newer is required',
      },
      false,
    );
    expect(upd.kind).toBe('runtime-update');
    expect(upd.vars.required).toBe('2.1.0');
    expect(upd.actions).toEqual(['update']);

    expect(turnErrorCopy({ message: 'turn_limit reached' }, false, 'worker').why).toContain(
      '这个任务',
    );
    expect(turnErrorCopy({ message: 'turn_limit reached' }, false, 'coordinator').actions).toEqual([
      'continue',
    ]);

    expect(
      turnErrorCopy({ message: 'Runner error: ENOSPC: no space left on device' }, false).title,
    ).toBe('执行机磁盘已满');
    expect(turnErrorCopy({ message: 'ENOSPC: no space left on device' }, false).title).toBe(
      '磁盘空间不足',
    );
    expect(turnErrorCopy({ message: 'mysterious failure' }, false).kind).toBe('unknown');
  });
});
