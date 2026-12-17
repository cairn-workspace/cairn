import type { GlyphKind } from './components/status-glyph.js';
import type { Phase } from './fixtures/records.js';

export interface PhaseUi {
  chip: string;
  tone: 'idle' | 'running' | 'confirm' | 'done' | 'failed';
  action: string | null;
  placeholder: string | null;
}

export const IN_FLIGHT_PHASES: ReadonlySet<Phase> = new Set<Phase>(['planning', 'building']);

export const isInFlightPhase = (phase: string): boolean => IN_FLIGHT_PHASES.has(phase as Phase);

export const PHASE_UI: Record<Phase, PhaseUi> = {
  todo: { chip: '待开始', tone: 'idle', action: '开始', placeholder: null },
  queued: { chip: '运行中', tone: 'idle', action: null, placeholder: null },
  planning: {
    chip: '规划中',
    tone: 'running',
    action: null,
    placeholder: '补充说明，执行过程中即可送达',
  },
  confirm: { chip: '确认', tone: 'confirm', action: '确认', placeholder: '请求修改…' },
  building: {
    chip: '执行中',
    tone: 'running',
    action: null,
    placeholder: '补充说明，执行过程中即可送达',
  },
  needs_input: { chip: '待回答', tone: 'confirm', action: '回答', placeholder: '回答它的问题…' },
  waiting_merge: {
    chip: '待合并',
    tone: 'confirm',
    action: '合并',
    placeholder: '发送消息以继续调整或合并…',
  },
  done: {
    chip: '已完成',
    tone: 'done',
    action: '重开',
    placeholder: '发送消息以继续这个任务…',
  },
  failed: {
    chip: '失败',
    tone: 'failed',
    action: '重新运行',
    placeholder: '请求修改…',
  },
  stopped: {
    chip: '已停止',
    tone: 'idle',
    action: '重新运行',
    placeholder: '发送消息以重新开始…',
  },
  closed: { chip: '已归档', tone: 'idle', action: null, placeholder: null },
};

export const ACCENT_INK = 'text-(--accent-text)';
export const RUNNING_INK = 'text-running-text';
const QUIET_INK = 'text-content-secondary';

const PLAN_INK = 'text-content-secondary';

export const PHASE_STATUS: Record<Phase, { glyph: GlyphKind; ink: string }> = {
  todo: { glyph: 'todo', ink: QUIET_INK },
  queued: { glyph: 'queued', ink: QUIET_INK },
  planning: { glyph: 'quarter', ink: PLAN_INK },
  confirm: { glyph: 'half', ink: ACCENT_INK },
  building: { glyph: 'three-quarter', ink: RUNNING_INK },
  needs_input: { glyph: 'half', ink: ACCENT_INK },
  waiting_merge: { glyph: 'half', ink: ACCENT_INK },
  failed: { glyph: 'failed', ink: 'text-destructive' },
  done: { glyph: 'done', ink: RUNNING_INK },
  stopped: { glyph: 'closed', ink: QUIET_INK },
  closed: { glyph: 'closed', ink: 'text-content-faint' },
};
