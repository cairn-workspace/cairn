import { describe, expect, it } from 'vitest';
import {
  buildFavoriteTeamPreset,
  type CandidateModelInput,
  recommendForTask,
  resolveModelProfile,
} from '../src/models/model-profiles.js';

const DOUBAO_POOL: CandidateModelInput[] = [
  {
    provider: 'acp:doubao',
    modelId: 'person-deepseek-v4-1-flash-261017',
    label: 'DeepSeek V4.1',
    available: true,
    quotaHealth: 'ok',
    thinkingLevels: ['low', 'medium', 'high'],
    thinkingDefault: 'medium',
  },
  {
    provider: 'acp:doubao',
    modelId: 'person-kimi-k3-2-flash',
    label: 'Kimi K3.2 Flash',
    available: true,
    quotaHealth: 'ok',
    thinkingLevels: ['medium', 'high'],
    thinkingDefault: 'high',
  },
  {
    provider: 'acp:doubao',
    modelId: 'person-glm-5',
    label: 'GLM-5',
    available: true,
    quotaHealth: 'ok',
    thinkingLevels: ['low', 'medium', 'high'],
    thinkingDefault: 'medium',
  },
  {
    provider: 'acp:doubao',
    modelId: 'person-qwen3-coder',
    label: 'Qwen3 Coder',
    available: true,
    quotaHealth: 'ok',
    thinkingLevels: ['low', 'medium', 'high'],
    thinkingDefault: 'low',
  },
  {
    provider: 'acp:doubao',
    modelId: 'doubao-seed-code',
    label: '豆包 Seed Code',
    available: true,
    quotaHealth: 'ok',
    thinkingLevels: ['low', 'medium', 'high'],
    thinkingDefault: 'medium',
  },
  {
    provider: 'acp:doubao',
    modelId: 'person-mimo-v2',
    label: 'MiMo V2',
    available: true,
    quotaHealth: 'ok',
    thinkingLevels: ['low', 'medium'],
    thinkingDefault: 'low',
  },
];

describe('model-profiles', () => {
  it('strips Doubao person- prefix when resolving builtin profiles', () => {
    const ds = resolveModelProfile(
      'acp:doubao',
      'person-deepseek-v4-1-flash-261017',
      'DeepSeek V4.1',
    );
    expect(ds.source).toBe('builtin');
    expect(ds.family).toBe('deepseek');

    const kimi = resolveModelProfile('acp:doubao', 'person-kimi-k3-2-flash', 'Kimi K3.2 Flash');
    expect(kimi.source).toBe('builtin');
    expect(kimi.family).toBe('kimi');

    const glm = resolveModelProfile('acp:doubao', 'person-glm-5', 'GLM-5');
    expect(glm.source).toBe('builtin');
    expect(glm.family).toBe('zhipu');
  });

  it('falls back to estimated profile for unknown newly released models', () => {
    const est = resolveModelProfile('acp:doubao', 'doubao-brand-new-9-mini', 'Brand New 9 Mini');
    expect(est.source).toBe('estimated');
    expect(est.shortTag).toBe('估算画像');
    expect(est.strengths.length).toBeGreaterThan(0);
    expect(est.tradeoffs.length).toBeGreaterThan(0);
  });

  it('recommends only from the active Doubao pool and picks distinct family reviewer in multi-agent mode', () => {
    const rec = recommendForTask(
      '跨前后端开发一个带权限的新设置页，并找另一个模型做独立审查',
      DOUBAO_POOL,
      {
        strategy: 'balanced',
        locale: 'zh-CN',
      },
    );
    expect(rec.mode).toBe('multi');
    expect(rec.roles).toHaveLength(4);
    for (const role of rec.roles) {
      expect(role.candidate.provider).toBe('acp:doubao');
    }
    const backend = rec.roles.find((r) => r.roleKey === 'backend');
    const reviewer = rec.roles.find((r) => r.roleKey === 'reviewer');
    expect(backend).toBeDefined();
    expect(reviewer).toBeDefined();
    expect(reviewer?.crossFamilyReview).toBe(true);
    expect(reviewer?.profile.family).not.toBe(backend?.profile.family);
  });

  it('deprioritizes low-quota models and reports them transparently in avoided list', () => {
    const mixed: CandidateModelInput[] = [
      ...DOUBAO_POOL.map((m) =>
        m.modelId === 'person-deepseek-v4-1-flash-261017'
          ? { ...m, quotaHealth: 'low' as const }
          : m,
      ),
      {
        provider: 'antigravity',
        modelId: 'claude-sonnet-5-5',
        label: 'Claude Sonnet 5.5',
        available: true,
        quotaHealth: 'exhausted',
      },
      {
        provider: 'antigravity',
        modelId: 'gemini-pro-orchestrator-neon',
        label: 'Orchestrator (Neon)',
        available: true,
        quotaHealth: 'ok',
      },
    ];
    const rec = recommendForTask('跨前后端开发一个带权限的新设置页，并审查', mixed, {
      strategy: 'balanced',
      locale: 'zh-CN',
    });
    const avoidedIds = rec.avoided.map((a) => a.candidate.modelId);
    expect(avoidedIds).toContain('person-deepseek-v4-1-flash-261017');
    expect(avoidedIds).toContain('claude-sonnet-5-5');
    for (const role of rec.roles) {
      expect(avoidedIds).not.toContain(role.candidate.modelId);
    }
  });

  it('preserves manual roleNote entries when building favorite team presets', () => {
    const pool: CandidateModelInput[] = [
      {
        provider: 'antigravity',
        modelId: 'gemini-pro-orchestrator-neon',
        label: 'Orchestrator (Neon)',
        available: true,
        quotaHealth: 'ok',
      },
      ...DOUBAO_POOL,
    ];
    const preset = buildFavoriteTeamPreset(
      pool,
      [
        {
          provider: 'antigravity',
          modelId: 'gemini-pro-orchestrator-neon',
          thinkingLevel: null,
          roleNote: '手写备注：所有复杂任务总指挥',
          roleNoteSource: 'manual',
        },
      ],
      { goal: 'balanced', locale: 'zh-CN' },
    );
    expect(preset.items).toHaveLength(4);
    expect(preset.preservedManualCount).toBe(1);
    const orch = preset.items.find((i) => i.modelId === 'gemini-pro-orchestrator-neon');
    expect(orch?.preservedManual).toBe(true);
    expect(orch?.roleNote).toBe('手写备注：所有复杂任务总指挥');
    expect(orch?.roleNoteSource).toBe('manual');
  });
});
