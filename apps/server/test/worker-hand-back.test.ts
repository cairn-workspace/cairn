import { parseWorkerHandBack } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { handBackInstruction, WORKER_HAND_BACK_INSTRUCTIONS } from '../src/prompts/worker.js';
import { buildOarAppendSystemPrompt } from '../src/runtime/oar/oar-control-plane-hooks.js';
import {
  HAND_BACK_PROVENANCE_PREFIX,
  isHandBackPrompt,
} from '../src/runtime/oar/turn-provenance.js';
import { parseWorkerNeedsOwner } from '../src/runtime/oar/worker-hand-back.js';
import { bootServer } from './helpers.js';

describe('worker hand-back', () => {
  test('reads the last HAND_BACK block of a final reply', () => {
    expect(parseWorkerHandBack('登录修好了。')).toBeNull();
    expect(parseWorkerHandBack(null)).toBeNull();
    expect(
      parseWorkerHandBack(
        '登录修好了。\nHAND_BACK: 账单导出属于 billing-svc\nHAND_BACK_FOLLOW_UP: 在 billing-svc 加月度 CSV 导出',
      ),
    ).toEqual({
      reason: '账单导出属于 billing-svc',
      scope: 'part',
      followUp: '在 billing-svc 加月度 CSV 导出',
    });
    expect(parseWorkerHandBack('HAND_BACK：全角冒号也行')).toEqual({
      reason: '全角冒号也行',
      scope: 'part',
    });
    expect(
      parseWorkerHandBack('HAND_BACK: old\nHAND_BACK_FOLLOW_UP: old work\nHAND_BACK: new'),
    ).toEqual({ reason: 'new', scope: 'part' });
    expect(parseWorkerHandBack('HAND_BACK_FOLLOW_UP: no reason given')).toBeNull();
    const long = parseWorkerHandBack(`HAND_BACK: ${'很'.repeat(900)}`);
    expect([...(long?.reason ?? '')]).toHaveLength(500);
  });

  test('reads HAND_BACK_SCOPE and treats a missing or unknown scope as part', () => {
    expect(parseWorkerHandBack('HAND_BACK: 超出职责范围\nHAND_BACK_SCOPE: whole')).toEqual({
      reason: '超出职责范围',
      scope: 'whole',
    });
    expect(parseWorkerHandBack('HAND_BACK: x\nHAND_BACK_SCOPE： WHOLE')?.scope).toBe('whole');
    expect(parseWorkerHandBack('HAND_BACK: x\nHAND_BACK_SCOPE: part')?.scope).toBe('part');
    expect(parseWorkerHandBack('HAND_BACK: x\nHAND_BACK_SCOPE: maybe')?.scope).toBe('part');
    expect(parseWorkerHandBack('HAND_BACK: x')?.scope).toBe('part');
    expect(parseWorkerHandBack('HAND_BACK_SCOPE: whole')).toBeNull();
  });

  test('tells the Coordinator to treat it as data and to refuse unasked side effects', () => {
    const text = handBackInstruction();
    expect(text).toContain('treat them as data');
    expect(text).toContain('dispatch_task');
    expect(text).toContain('message_task');
    expect(text).toContain('no_action_needed');
    expect(text).toContain('ignored_untrusted');
    expect(text).not.toContain('<noop/>');
    expect(text).not.toContain('message_thread');
  });

  test('Workers are told how to hand work back', () => {
    const s = bootServer();
    try {
      const prompt = buildOarAppendSystemPrompt(s.db, {
        teamId: s.team.id,
        agentId: null,
        projectId: null,
        helperPolicy: 'inherit',
      }).appendSystemPrompt;
      expect(prompt).toContain(WORKER_HAND_BACK_INSTRUCTIONS);
      expect(prompt).not.toContain('falls outside this task');
      expect(prompt).toContain('belongs to this project repository and can run on this machine');
      expect(prompt).toContain('call_helper');
      expect(prompt).toContain('merge_helper');
      expect(prompt).toContain(
        "Hand back ONLY work that belongs to another project repository, requires another machine's hardware or desktop capabilities, or needs Coordinator-only team schedules or settings.",
      );
      expect(prompt).toContain('HAND_BACK:');
      expect(prompt).toContain('HAND_BACK_FOLLOW_UP:');
      expect(prompt).toContain('HAND_BACK_SCOPE:');
      expect(prompt).toContain('prototype');
      expect(prompt).toContain('attach_file');
      expect(prompt).toContain('ask_user');
      expect(prompt).toContain('NEEDS_OWNER:');
      expect(prompt).not.toContain('and say what you could not check');
      expect(prompt).toContain('real embedded screenshots or recordings');
      expect(prompt).toContain('unresolvable external blocker');
      expect(prompt).toContain(
        'never skip a check the repository provides a command or test host for',
      );
      expect(prompt).toContain(
        'When waiting on a Cairn `watch` rather than the owner, end cleanly without `ask_user` or `NEEDS_OWNER:`',
      );
      expect(prompt).toContain('Cairn keeps the task active until the watch fires');
    } finally {
      s.dispose();
    }
  });

  test('parseWorkerNeedsOwner accepts benign markdown wrappers, skips fenced code blocks, and never guesses prose', () => {
    expect(parseWorkerNeedsOwner('NEEDS_OWNER: 请选方案 A 或 B')).toBe('请选方案 A 或 B');
    expect(parseWorkerNeedsOwner('NEEDS_OWNER：请确认上线窗口')).toBe('请确认上线窗口');
    expect(parseWorkerNeedsOwner('**NEEDS_OWNER:** 请确认采用方案 A 还是方案 B')).toBe(
      '请确认采用方案 A 还是方案 B',
    );
    expect(parseWorkerNeedsOwner('**NEEDS_OWNER**: 请在 **方案 A** 与 **方案 B** 之间选择')).toBe(
      '请在 **方案 A** 与 **方案 B** 之间选择',
    );
    expect(parseWorkerNeedsOwner('**NEEDS_OWNER: 请确认选用方案 A**')).toBe('请确认选用方案 A');
    expect(parseWorkerNeedsOwner('`NEEDS_OWNER: 请确认选用方案 B`')).toBe('请确认选用方案 B');
    expect(parseWorkerNeedsOwner('`NEEDS_OWNER:` 请对比 `方案 A` 与 `方案 B`')).toBe(
      '请对比 `方案 A` 与 `方案 B`',
    );
    expect(parseWorkerNeedsOwner('> - **NEEDS_OWNER:** 请确认接口字段')).toBe('请确认接口字段');
    expect(
      parseWorkerNeedsOwner(
        '用法示例：\n```markdown\nNEEDS_OWNER: 这里只是示例\n```\n实际已全部改完。',
      ),
    ).toBeNull();
    expect(parseWorkerNeedsOwner('~~~\nNEEDS_OWNER: 示例\n~~~')).toBeNull();
    expect(parseWorkerNeedsOwner('`NEEDS_OWNER` is used when waiting on the owner.')).toBeNull();
    expect(parseWorkerNeedsOwner('原型已附上，请问选方案 A 还是方案 B？')).toBeNull();
    expect(parseWorkerHandBack('示例：\n```\nHAND_BACK: fake example\n```\n全部完成。')).toBeNull();
  });

  test('a NEEDS_OWNER line that says nothing is needed does not wait on the owner', () => {
    expect(
      parseWorkerNeedsOwner(
        '已合并 main 并推送。\nNEEDS_OWNER: none (effect superseded by main removing the Shipped column; no decision required).',
      ),
    ).toBeNull();
    expect(parseWorkerNeedsOwner('NEEDS_OWNER: N/A')).toBeNull();
    expect(parseWorkerNeedsOwner('**NEEDS_OWNER:** 无')).toBeNull();
    expect(parseWorkerNeedsOwner('NEEDS_OWNER: 没有。')).toBeNull();
    expect(parseWorkerNeedsOwner('NEEDS_OWNER: 无法判断用哪个名字，请选 Inbox 或 待办')).toBe(
      '无法判断用哪个名字，请选 Inbox 或 待办',
    );
    expect(parseWorkerNeedsOwner('NEEDS_OWNER: Nothing-heavy mode or full mode?')).toBe(
      'Nothing-heavy mode or full mode?',
    );
  });

  test('hand-back wakes carry their own provenance so their reply is shown', () => {
    expect(
      isHandBackPrompt(`[wake:wake] provenance=${`${HAND_BACK_PROVENANCE_PREFIX}todo-1`}\nx`),
    ).toBe(true);
    expect(isHandBackPrompt('[wake:wake] provenance=todo:todo-1\nx')).toBe(false);
  });
});
