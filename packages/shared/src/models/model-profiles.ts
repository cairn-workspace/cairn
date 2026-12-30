export type ModelRoleKey =
  'planning' | 'coding' | 'frontend' | 'long_context' | 'review' | 'fast_routine';

export type AdvisorStrategy = 'quality' | 'balanced' | 'budget';

export type TeamPresetGoal = 'balanced' | 'saver' | 'frontend';

export type QuotaHealth = 'ok' | 'low' | 'exhausted' | 'unknown';

export type ModelProfileSource = 'builtin' | 'estimated';

export type ModelProfileLocale = 'zh-CN' | 'en-US';

export interface ModelCapabilityScores {
  readonly logic: number;
  readonly code: number;
  readonly vision: number;
  readonly speed: number;
  readonly longContext: number;
}

export interface ModelProfile {
  readonly family: string;
  readonly source: ModelProfileSource;
  readonly shortTag: string;
  readonly tagline: string;
  readonly strengths: readonly string[];
  readonly tradeoffs: readonly string[];
  readonly bestRoles: readonly ModelRoleKey[];
  readonly roleLabels: readonly string[];
  readonly scores: ModelCapabilityScores;
  readonly costTier: 0 | 1 | 2 | 3 | 4;
  readonly defaultRoleNote: string;
}

export interface CandidateModelInput {
  readonly provider: string;
  readonly modelId: string;
  readonly label?: string;
  readonly available?: boolean;
  readonly quotaHealth?: QuotaHealth;
  readonly thinkingLevels?: readonly string[];
  readonly thinkingDefault?: string;
}

export interface ExistingFavoriteInput {
  readonly provider: string;
  readonly modelId: string;
  readonly thinkingLevel?: string | null;
  readonly serviceTier?: string | null;
  readonly roleNote?: string | null;
  readonly roleNoteSource?: 'auto' | 'manual';
}

export interface RankedModelRecommendation {
  readonly candidate: CandidateModelInput;
  readonly profile: ModelProfile;
  readonly score: number;
  readonly matchPercent: number;
  readonly recommendedEffort: string | null;
  readonly quotaAvoided: boolean;
  readonly reason: string;
}

export interface MultiAgentRoleAssignment {
  readonly roleKey: 'planner' | 'backend' | 'frontend' | 'reviewer';
  readonly roleTitle: string;
  readonly roleSubtitle: string;
  readonly candidate: CandidateModelInput;
  readonly profile: ModelProfile;
  readonly recommendedEffort: string | null;
  readonly reason: string;
  readonly crossFamilyReview: boolean;
}

export type TaskIntentKind = 'multi' | 'long_context' | 'frontend' | 'bugfix' | 'batch' | 'general';

export interface TaskRecommendationResult {
  readonly intent: TaskIntentKind;
  readonly mode: 'single' | 'multi';
  readonly verdictTitle: string;
  readonly verdictReason: string;
  readonly cacheHint: string;
  readonly strategy: AdvisorStrategy;
  readonly primary: RankedModelRecommendation | null;
  readonly alternatives: readonly RankedModelRecommendation[];
  readonly roles: readonly MultiAgentRoleAssignment[];
  readonly avoided: readonly RankedModelRecommendation[];
  readonly runnerUpReason: string | null;
}

export interface FavoriteTeamPresetItem {
  readonly provider: string;
  readonly modelId: string;
  readonly label: string;
  readonly thinkingLevel: string | null;
  readonly serviceTier?: string | null;
  readonly roleNote: string;
  readonly roleNoteSource: 'auto' | 'manual';
  readonly preservedManual: boolean;
  readonly slotLabel: string;
  readonly profile: ModelProfile;
  readonly quotaHealth: QuotaHealth;
}

export interface FavoriteTeamPresetResult {
  readonly goal: TeamPresetGoal;
  readonly items: readonly FavoriteTeamPresetItem[];
  readonly avoided: readonly CandidateModelInput[];
  readonly preservedManualCount: number;
}

interface LocalizedProfileSpec {
  readonly family: string;
  readonly pattern: RegExp;
  readonly scores: ModelCapabilityScores;
  readonly costTier: 0 | 1 | 2 | 3 | 4;
  readonly bestRoles: readonly ModelRoleKey[];
  readonly zh: {
    readonly shortTag: string;
    readonly tagline: string;
    readonly strengths: readonly string[];
    readonly tradeoffs: readonly string[];
    readonly roleLabels: readonly string[];
    readonly defaultRoleNote: string;
  };
  readonly en: {
    readonly shortTag: string;
    readonly tagline: string;
    readonly strengths: readonly string[];
    readonly tradeoffs: readonly string[];
    readonly roleLabels: readonly string[];
    readonly defaultRoleNote: string;
  };
}

const BUILTIN_SPECS: readonly LocalizedProfileSpec[] = [
  {
    family: 'gemini-orchestrator',
    pattern: /orchestrator/i,
    scores: { logic: 95, code: 91, vision: 86, speed: 78, longContext: 96 },
    costTier: 3,
    bestRoles: ['planning', 'long_context', 'review'],
    zh: {
      shortTag: '总控规划',
      tagline: '专为多步骤拆解与调度协作设计的指挥官',
      strengths: ['擅长把大需求拆解清晰并统筹子助手', '全局视野宽广，长上下文规划稳定'],
      tradeoffs: ['纯小改动用它偏浪费额度，推理档位固定自适应'],
      roleLabels: ['总控规划', '大仓调研', '多Agent协作'],
      defaultRoleNote: '复杂需求总控拆解与多 Agent 调度',
    },
    en: {
      shortTag: 'Orchestrator',
      tagline: 'Built for multi-step planning and coordinating sub-agents',
      strengths: [
        'Breaks broad requests into clear steps cleanly',
        'Wide long-context planning stability',
      ],
      tradeoffs: ['Overkill for tiny edits; adaptive reasoning is fixed'],
      roleLabels: ['Planning', 'Long Context', 'Multi-Agent'],
      defaultRoleNote: 'Complex task planning and multi-agent coordination',
    },
  },
  {
    family: 'claude',
    pattern: /claude[-_ ]?opus/i,
    scores: { logic: 98, code: 96, vision: 88, speed: 58, longContext: 88 },
    costTier: 4,
    bestRoles: ['planning', 'review', 'coding'],
    zh: {
      shortTag: '架构审查',
      tagline: '啃硬骨头、架构权衡与高风险审查的王牌',
      strengths: ['复杂并发、迁移与安全审查判断老道', '长链条逻辑一致性顶尖，能揪隐蔽缺陷'],
      tradeoffs: ['额度消耗快且耗时偏长，不宜用于日常小修'],
      roleLabels: ['疑难架构', '独立审查', '复杂规划'],
      defaultRoleNote: '高风险架构决策与严格独立审查',
    },
    en: {
      shortTag: 'Deep Review',
      tagline: 'Top choice for hard architecture trade-offs and strict reviews',
      strengths: [
        'Strong judgment on concurrency, migrations, and risks',
        'Catches subtle bugs across long reasoning chains',
      ],
      tradeoffs: ['Uses quota fast and runs slower; skip for minor tweaks'],
      roleLabels: ['Architecture', 'Code Review', 'Planning'],
      defaultRoleNote: 'High-risk architecture decisions and strict review',
    },
  },
  {
    family: 'claude',
    pattern: /claude[-_ ]?sonnet/i,
    scores: { logic: 94, code: 97, vision: 92, speed: 80, longContext: 86 },
    costTier: 2,
    bestRoles: ['coding', 'frontend', 'review'],
    zh: {
      shortTag: '全栈主力',
      tagline: '日常全栈开发与工程细节打磨的标杆',
      strengths: ['代码风格稳、边界处理细，返工率低', '前端审美与交互细节还原出色'],
      tradeoffs: ['高强度多轮使用较快触及窗口上限'],
      roleLabels: ['核心编码', '前端视觉', '交叉审查'],
      defaultRoleNote: '核心代码编写与前端交互精修',
    },
    en: {
      shortTag: 'Core Coding',
      tagline: 'Dependable daily driver for full-stack code and polish',
      strengths: [
        'Clean edits with careful edge-case handling',
        'Strong frontend craft and interaction polish',
      ],
      tradeoffs: ['Heavy multi-turn use hits quota windows faster'],
      roleLabels: ['Coding', 'Frontend UI', 'Review'],
      defaultRoleNote: 'Core feature implementation and UI polish',
    },
  },
  {
    family: 'claude',
    pattern: /claude[-_ ]?haiku/i,
    scores: { logic: 76, code: 79, vision: 74, speed: 95, longContext: 80 },
    costTier: 0,
    bestRoles: ['fast_routine', 'coding'],
    zh: {
      shortTag: '极速省额',
      tagline: '响应极快的日常小改与批处理帮手',
      strengths: ['秒级回复，适合改文案、查问题和补小单测', '显著帮主力旗舰省下额度'],
      tradeoffs: ['复杂跨模块重构建议交给更强模型'],
      roleLabels: ['轻量快改', '批量单测', '省额度'],
      defaultRoleNote: '日常快改、小单测与摘要整理',
    },
    en: {
      shortTag: 'Fast & Light',
      tagline: 'Quick helper for small edits and routine tasks',
      strengths: ['Low latency for copy tweaks and small tests', 'Saves quota on flagship models'],
      tradeoffs: ['Escalate complex cross-module refactors'],
      roleLabels: ['Fast Routine', 'Unit Tests', 'Quota Saver'],
      defaultRoleNote: 'Quick edits, unit tests, and summaries',
    },
  },
  {
    family: 'gemini',
    pattern: /gemini.*flash/i,
    scores: { logic: 79, code: 81, vision: 84, speed: 97, longContext: 96 },
    costTier: 0,
    bestRoles: ['fast_routine', 'long_context', 'frontend'],
    zh: {
      shortTag: '快改省额',
      tagline: '极速省额度的日常小修与长文初筛利器',
      strengths: ['延迟极低，同时拥有超大上下文扫描能力', '适合批量单测、文档整理和日常快改'],
      tradeoffs: ['疑难并发 Bug 和重大架构决策不够稳'],
      roleLabels: ['极速省额', '长文初筛', '快速小改'],
      defaultRoleNote: '快改文案、批量单测与长文初筛',
    },
    en: {
      shortTag: 'Fast Flash',
      tagline: 'Ultra-fast option for quick edits and long-doc scans',
      strengths: [
        'Very low latency with huge context window',
        'Great for batch tests and quick doc cleanup',
      ],
      tradeoffs: ['Less suited for hard architecture or concurrency bugs'],
      roleLabels: ['Fast Routine', 'Long Context', 'Quota Saver'],
      defaultRoleNote: 'Quick copy edits, batch tests, and fast scans',
    },
  },
  {
    family: 'gemini',
    pattern: /gemini[-_ ]?4/i,
    scores: { logic: 93, code: 91, vision: 90, speed: 80, longContext: 97 },
    costTier: 2,
    bestRoles: ['planning', 'long_context', 'frontend'],
    zh: {
      shortTag: '长文全能',
      tagline: '兼具大上下文理解与多模态平衡的主力',
      strengths: ['处理超大代码库和多模态材料很稳', '规划、编码与视觉理解比较均衡'],
      tradeoffs: ['纯省额小修场景不如 Flash 划算'],
      roleLabels: ['大仓梳理', '多模态', '均衡主力'],
      defaultRoleNote: '长上下文分析与多模态全栈任务',
    },
    en: {
      shortTag: 'All-Rounder',
      tagline: 'Balanced flagship strong at long context and multimodal work',
      strengths: [
        'Handles large repos and visual inputs reliably',
        'Well-rounded planning, coding, and vision',
      ],
      tradeoffs: ['Less cost-effective than Flash for tiny edits'],
      roleLabels: ['Long Context', 'Multimodal', 'Balanced'],
      defaultRoleNote: 'Long-context analysis and multimodal tasks',
    },
  },
  {
    family: 'deepseek',
    pattern: /deepseek/i,
    scores: { logic: 93, code: 94, vision: 56, speed: 84, longContext: 82 },
    costTier: 1,
    bestRoles: ['coding', 'planning', 'review'],
    zh: {
      shortTag: '逻辑代码',
      tagline: '代码逻辑与排错最稳的性价比主力',
      strengths: ['后端算法、复杂重构和疑难 Bug 排查严谨', '在豆包套餐里推理效率高、额度友好'],
      tradeoffs: ['看设计稿截图写前端不如视觉强项直观'],
      roleLabels: ['后端代码', '排错调试', '性价比'],
      defaultRoleNote: '后端核心实现与疑难 Bug 排查',
    },
    en: {
      shortTag: 'Code & Logic',
      tagline: 'High-value powerhouse for backend logic and debugging',
      strengths: [
        'Rigorous reasoning for algorithms and hard bugs',
        'Efficient quota usage inside Doubao plans',
      ],
      tradeoffs: ['Weaker on screenshot-to-UI visual tasks'],
      roleLabels: ['Backend Code', 'Debugging', 'High Value'],
      defaultRoleNote: 'Backend implementation and bug investigation',
    },
  },
  {
    family: 'kimi',
    pattern: /kimi|moonshot/i,
    scores: { logic: 89, code: 84, vision: 68, speed: 66, longContext: 96 },
    costTier: 2,
    bestRoles: ['long_context', 'planning', 'coding'],
    zh: {
      shortTag: '长文调研',
      tagline: '超长上下文读大仓与深度梳理好手',
      strengths: ['一次吞下大量源码或长文档做全局梳理', '中文需求与历史规范理解自然准确'],
      tradeoffs: ['深度思考耗额较多，小改动响应偏慢'],
      roleLabels: ['读大仓长文', '深度调研', '老项目接管'],
      defaultRoleNote: '全局源码调研与超长文档梳理',
    },
    en: {
      shortTag: 'Long Context',
      tagline: 'Built for huge repositories and deep technical research',
      strengths: [
        'Digests large codebases and specs coherently',
        'Natural comprehension of long Chinese docs',
      ],
      tradeoffs: ['Thinking overhead makes tiny edits slower'],
      roleLabels: ['Long Context', 'Research', 'Legacy Repo'],
      defaultRoleNote: 'Large repo research and long-doc synthesis',
    },
  },
  {
    family: 'zhipu',
    pattern: /(^|[-_/])(glm|chatglm|zhipu)/i,
    scores: { logic: 87, code: 86, vision: 74, speed: 78, longContext: 84 },
    costTier: 1,
    bestRoles: ['review', 'coding', 'planning'],
    zh: {
      shortTag: '稳健全栈',
      tagline: '中文规范执行稳健、适合交叉审查的多面手',
      strengths: ['听得懂复杂中文步骤规范，不易跑偏', '与 DeepSeek / Kimi 异构，适合交叉审查'],
      tradeoffs: ['极端底层架构难题上限略逊顶级王牌'],
      roleLabels: ['交叉审查', '中文规范', '全栈替补'],
      defaultRoleNote: '中文规范落地与独立交叉审查',
    },
    en: {
      shortTag: 'Steady Review',
      tagline: 'Reliable generalist great for specs and cross-family review',
      strengths: [
        'Follows multi-step Chinese specs without drifting',
        'Distinct model family for unbiased reviews',
      ],
      tradeoffs: ['Slightly below top flagships on extreme architecture'],
      roleLabels: ['Code Review', 'Specs', 'Generalist'],
      defaultRoleNote: 'Spec execution and independent code review',
    },
  },
  {
    family: 'qwen',
    pattern: /qwen|千问/i,
    scores: { logic: 82, code: 88, vision: 56, speed: 88, longContext: 82 },
    costTier: 1,
    bestRoles: ['coding', 'fast_routine'],
    zh: {
      shortTag: '代码单测',
      tagline: '多语言代码规范好、补单测写补丁手速快',
      strengths: ['TS / Python / Go / Rust 语法规范稳健', '批处理单测、修 lint 和局部重构利落'],
      tradeoffs: ['模糊大需求需先拆解步骤，视觉不是强项'],
      roleLabels: ['补单测', '多语言代码', '快速小改'],
      defaultRoleNote: '快速小改、多语言补丁与批量单测',
    },
    en: {
      shortTag: 'Coder & Tests',
      tagline: 'Clean multi-language coder great for unit tests and patches',
      strengths: [
        'Solid syntax across TS, Python, Go, and Rust',
        'Crisp for batch tests and lint fixes',
      ],
      tradeoffs: ['Less suited for visual UI or vague open-ended plans'],
      roleLabels: ['Unit Tests', 'Coding', 'Fast Patches'],
      defaultRoleNote: 'Fast patches, lint fixes, and batch unit tests',
    },
  },
  {
    family: 'doubao',
    pattern: /doubao[-_ ]?(?:seed[-_ ]?(?:code|2)|code)|seed[-_ ]?code/i,
    scores: { logic: 81, code: 85, vision: 93, speed: 86, longContext: 92 },
    costTier: 1,
    bestRoles: ['frontend', 'coding', 'long_context'],
    zh: {
      shortTag: '前端视觉',
      tagline: '看截图写前端 UI 与视觉比对的国产强项',
      strengths: ['原生视觉理解强，对照截图还原界面准确', '支持 256K 上下文，前端多轮微调顺滑'],
      tradeoffs: ['极难底层并发推理建议交给强逻辑模型'],
      roleLabels: ['看图写前端', 'UI 还原', '长上下文'],
      defaultRoleNote: '看截图还原 UI 与前端页面实现',
    },
    en: {
      shortTag: 'Visual UI',
      tagline: 'Strong native vision for screenshot-to-UI frontend work',
      strengths: [
        'Accurate UI reproduction from screenshots and mocks',
        'Smooth multi-turn frontend tweaks with 256K context',
      ],
      tradeoffs: ['Hand hard concurrency logic to stronger reasoners'],
      roleLabels: ['Frontend UI', 'Vision', 'Long Context'],
      defaultRoleNote: 'Screenshot-to-UI and frontend implementation',
    },
  },
  {
    family: 'mimo',
    pattern: /mimo|xiaomi/i,
    scores: { logic: 74, code: 73, vision: 76, speed: 94, longContext: 78 },
    costTier: 0,
    bestRoles: ['fast_routine', 'frontend'],
    zh: {
      shortTag: '轻快省额',
      tagline: '响应轻快、日常文案与轻量任务省心搭档',
      strengths: ['响应快，适合文案、总结和清单整理', '额度消耗宽松，减少日常高频小任务负担'],
      tradeoffs: ['重型跨模块工程需要更强主力或交叉审查'],
      roleLabels: ['轻量省额', '文档文案', '快速问答'],
      defaultRoleNote: '文档总结、文案润色与轻量任务',
    },
    en: {
      shortTag: 'Light & Fast',
      tagline: 'Responsive everyday partner for copy and light tasks',
      strengths: [
        'Fast replies for summaries, copy, and checklists',
        'Generous usage headroom for routine prompts',
      ],
      tradeoffs: ['Pair with stronger models on heavy refactors'],
      roleLabels: ['Quota Saver', 'Docs & Copy', 'Quick Q&A'],
      defaultRoleNote: 'Summaries, copy polish, and light tasks',
    },
  },
  {
    family: 'devin',
    pattern: /(^|[-_/])swe[-_ ]?\d/i,
    scores: { logic: 89, code: 92, vision: 64, speed: 80, longContext: 84 },
    costTier: 2,
    bestRoles: ['coding', 'review'],
    zh: {
      shortTag: '工程实作',
      tagline: '专注软件工程修改与测试闭环的实作型模型',
      strengths: ['端到端定位代码并完成补丁测试能力稳', '多文件工程改动节奏干脆'],
      tradeoffs: ['纯前端审美与看图写 UI 并非主打强项'],
      roleLabels: ['核心编码', '修 Bug', '测试闭环'],
      defaultRoleNote: '多文件工程修改与自动测试闭环',
    },
    en: {
      shortTag: 'SWE Coder',
      tagline: 'Software engineering specialist for code edits and tests',
      strengths: [
        'Steady end-to-end bug fixing and verification',
        'Direct multi-file engineering execution',
      ],
      tradeoffs: ['Not primarily tuned for visual UI styling'],
      roleLabels: ['Coding', 'Bugfix', 'Testing'],
      defaultRoleNote: 'Multi-file engineering fixes and test loops',
    },
  },
  {
    family: 'openai',
    pattern: /(^|[-_/])(gpt[-_ ]?5|codex|o[34])/i,
    scores: { logic: 94, code: 95, vision: 86, speed: 79, longContext: 88 },
    costTier: 3,
    bestRoles: ['coding', 'planning', 'review'],
    zh: {
      shortTag: '全能强推',
      tagline: '代码与复杂推理双强的通用主力模型',
      strengths: ['复杂逻辑推演与工程重构命中率高', '可胜任规划、实现与独立交叉审查'],
      tradeoffs: ['消耗相对偏高，简单批处理建议用轻量模型'],
      roleLabels: ['核心编码', '复杂规划', '交叉审查'],
      defaultRoleNote: '复杂逻辑实现与跨家族交叉审查',
    },
    en: {
      shortTag: 'Strong All-Round',
      tagline: 'Top-tier reasoning and coding generalist',
      strengths: [
        'High accuracy on complex logic and refactors',
        'Strong across planning, coding, and reviews',
      ],
      tradeoffs: ['Higher quota cost; reserve lighter models for bulk work'],
      roleLabels: ['Coding', 'Planning', 'Review'],
      defaultRoleNote: 'Complex logic implementation and cross-review',
    },
  },
];

function stripProviderPrefix(modelId: string): string {
  return modelId
    .trim()
    .toLowerCase()
    .replace(/^acp:[^/]+\//, '')
    .replace(/^person-/, '');
}

function estimateProfile(
  provider: string,
  modelId: string,
  label: string | undefined,
  locale: ModelProfileLocale,
): ModelProfile {
  const tokenText = `${provider} ${stripProviderPrefix(modelId)} ${label ?? ''}`.toLowerCase();
  const isFast = /\b(flash|mini|lite|nano|fast|turbo|tiny)\b/.test(tokenText);
  const isHeavy = /\b(opus|pro|max|reason|think|ultra|r1)\b/.test(tokenText);
  const isCoder = /\b(code|coder|swe|codex|dev)\b/.test(tokenText);
  const isVision = /\b(vision|vl|omni|visual|seed)\b/.test(tokenText);

  const logic = Math.min(92, Math.max(66, 74 + (isHeavy ? 14 : 0) - (isFast ? 8 : 0)));
  const code = Math.min(
    92,
    Math.max(66, 75 + (isCoder ? 13 : 0) + (isHeavy ? 6 : 0) - (isFast ? 6 : 0)),
  );
  const vision = Math.min(90, Math.max(58, 66 + (isVision ? 18 : 0)));
  const speed = Math.min(95, Math.max(58, 76 + (isFast ? 16 : 0) - (isHeavy ? 14 : 0)));
  const longContext = Math.min(
    92,
    Math.max(70, 76 + (/long|256|1m|kimi|gemini/.test(tokenText) ? 12 : 0)),
  );
  const costTier: 0 | 1 | 2 | 3 | 4 = isFast ? 0 : isHeavy ? 3 : 1;

  const familyGuess = provider.replace(/^acp:/, '').trim().toLowerCase() || 'custom';
  const bestRoles: ModelRoleKey[] = isFast
    ? ['fast_routine']
    : isVision
      ? ['frontend', 'coding']
      : isHeavy
        ? ['planning', 'review']
        : isCoder
          ? ['coding']
          : ['coding', 'fast_routine'];

  if (locale === 'en-US') {
    return {
      family: familyGuess,
      source: 'estimated',
      shortTag: 'Estimated',
      tagline: 'New or unlisted model; profile estimated from naming hints',
      strengths: [
        isFast
          ? 'Likely fast and quota-friendly for routine work'
          : 'Estimated usable for standard coding tasks',
        'Can be manually annotated in Favorites anytime',
      ],
      tradeoffs: ['Unverified profile; avoid defaulting critical roles until tested'],
      bestRoles,
      roleLabels: ['Estimated', isFast ? 'Fast Routine' : isCoder ? 'Coding' : 'General'],
      scores: { logic, code, vision, speed, longContext },
      costTier,
      defaultRoleNote: isFast
        ? 'Routine edits & quick tasks (estimated)'
        : 'General engineering work (estimated)',
    };
  }

  return {
    family: familyGuess,
    source: 'estimated',
    shortTag: '估算画像',
    tagline: '尚未收录的新型号，已按名称特征做临时估算',
    strengths: [
      isFast ? '推测响应较快，适合日常小改与摘要' : '可正常手动选用并参与一般开发任务',
      '可在常用模型里手动补充用途说明',
    ],
    tradeoffs: ['未经内置实测校准，暂不建议作为关键角色首选'],
    bestRoles,
    roleLabels: ['估算画像', isFast ? '轻量任务' : isCoder ? '写代码' : '通用替补'],
    scores: { logic, code, vision, speed, longContext },
    costTier,
    defaultRoleNote: isFast ? '轻量快改与日常任务（估算）' : '常规开发与替补（估算）',
  };
}

export function resolveModelProfile(
  provider: string,
  modelId: string,
  label?: string,
  locale: ModelProfileLocale = 'zh-CN',
): ModelProfile {
  const bare = stripProviderPrefix(modelId);
  const search = `${bare} ${(label ?? '').toLowerCase()}`;
  const spec = BUILTIN_SPECS.find((entry) => entry.pattern.test(search));
  if (spec === undefined) {
    return estimateProfile(provider, modelId, label, locale);
  }
  const text = locale === 'en-US' ? spec.en : spec.zh;
  return {
    family: spec.family,
    source: 'builtin',
    shortTag: text.shortTag,
    tagline: text.tagline,
    strengths: text.strengths,
    tradeoffs: text.tradeoffs,
    bestRoles: spec.bestRoles,
    roleLabels: text.roleLabels,
    scores: spec.scores,
    costTier: spec.costTier,
    defaultRoleNote: text.defaultRoleNote,
  };
}

function classifyTaskIntent(taskText: string): TaskIntentKind {
  const text = taskText.trim().toLowerCase();
  if (text === '') return 'general';
  if (
    /跨|前后端|多模块|协作|审查|review|并发.*开发|新功能.*审查|权限.*设置|多\s*agent|multi-?agent/.test(
      text,
    )
  ) {
    return 'multi';
  }
  if (/5\s*万|大仓|老项目|通读|全局梳理|源码调研|长文档|重构调研|large repo|legacy/.test(text)) {
    return 'long_context';
  }
  if (
    /截图|设计稿|ui|前端|页面|样式|圆角|配色|视觉|动画|还原|screenshot|frontend|layout/.test(text)
  ) {
    return 'frontend';
  }
  if (
    /bug|报错|错别字|间距|文案|小改|微调|typo|spacing/.test(text) &&
    !/架构|并发|迁移|跨/.test(text)
  ) {
    return 'bugfix';
  }
  if (/批量|单测|单元测试|整理文档|总结|润色|unit test|docs|batch/.test(text)) {
    return 'batch';
  }
  return 'general';
}

function isQuotaWarn(health: QuotaHealth | undefined): boolean {
  return health === 'low' || health === 'exhausted';
}

function pickEffortForCandidate(
  candidate: CandidateModelInput,
  intent: TaskIntentKind,
  strategy: AdvisorStrategy,
): string | null {
  const levels = candidate.thinkingLevels ?? [];
  if (levels.length === 0) return null;
  if (strategy === 'budget' || intent === 'bugfix' || intent === 'batch') {
    return levels.includes('low') ? 'low' : (levels[0] ?? null);
  }
  if (strategy === 'quality' || intent === 'multi' || intent === 'long_context') {
    return levels.includes('high') ? 'high' : (levels[levels.length - 1] ?? null);
  }
  if (candidate.thinkingDefault && levels.includes(candidate.thinkingDefault)) {
    return candidate.thinkingDefault;
  }
  return levels.includes('medium') ? 'medium' : (levels[0] ?? null);
}

function weightSetOf(intent: TaskIntentKind): ModelCapabilityScores {
  switch (intent) {
    case 'multi':
      return { logic: 0.34, code: 0.32, vision: 0.16, speed: 0.08, longContext: 0.1 };
    case 'long_context':
      return { logic: 0.28, code: 0.18, vision: 0.04, speed: 0.1, longContext: 0.4 };
    case 'frontend':
      return { logic: 0.12, code: 0.28, vision: 0.46, speed: 0.1, longContext: 0.04 };
    case 'bugfix':
    case 'batch':
      return { logic: 0.14, code: 0.32, vision: 0.06, speed: 0.42, longContext: 0.06 };
    default:
      return { logic: 0.28, code: 0.38, vision: 0.14, speed: 0.14, longContext: 0.06 };
  }
}

function scoreCandidate(
  candidate: CandidateModelInput,
  profile: ModelProfile,
  intent: TaskIntentKind,
  strategy: AdvisorStrategy,
): { score: number; matchPercent: number; quotaAvoided: boolean } {
  const w = weightSetOf(intent);
  let score =
    profile.scores.logic * w.logic +
    profile.scores.code * w.code +
    profile.scores.vision * w.vision +
    profile.scores.speed * w.speed +
    profile.scores.longContext * w.longContext;

  if (strategy === 'quality') {
    score += (profile.scores.logic + profile.scores.code) * 0.05 - profile.scores.speed * 0.03;
  } else if (strategy === 'budget') {
    score += profile.scores.speed * 0.12 - profile.costTier * 4.5;
  } else {
    score += profile.scores.speed * 0.03 - profile.costTier * 1.2;
  }

  if (profile.source === 'estimated') score -= 4;

  const quotaAvoided = isQuotaWarn(candidate.quotaHealth);
  if (candidate.quotaHealth === 'exhausted') score -= 50;
  else if (candidate.quotaHealth === 'low') score -= 35;

  const matchPercent = Math.max(50, Math.min(98, Math.round(score)));
  return { score, matchPercent, quotaAvoided };
}

function verdictMeta(
  intent: TaskIntentKind,
  locale: ModelProfileLocale,
): { title: string; reason: string; cacheHint: string } {
  const zh = locale === 'zh-CN';
  switch (intent) {
    case 'multi':
      return zh
        ? {
            title: '建议多 Agent 协作（4 个角色）',
            reason: '任务跨规划、后端、前端与审查，拆给订阅内不同强项模型各司其职更稳。',
            cacheHint: '各子角色走独立工作树边界，避免单会话频繁切模型打散缓存。',
          }
        : {
            title: 'Multi-agent team recommended (4 roles)',
            reason:
              'Task spans planning, backend, UI, and review; split across complementary models in your subscriptions.',
            cacheHint: 'Run each role in an isolated worktree to preserve prompt caches.',
          };
    case 'long_context':
      return zh
        ? {
            title: '建议 1 个 Agent 直做（长文优先）',
            reason: '重点是一次读透大量源码或文档，锁死同一长上下文模型最连贯也最省额度。',
            cacheHint: '调研阶段保持同一模型和账号，最大化复用长上下文缓存。',
          }
        : {
            title: 'Single agent recommended (long context)',
            reason: 'Best handled by one model that holds the whole codebase coherently.',
            cacheHint: 'Stay on one model and account to keep prompt cache warm.',
          };
    case 'frontend':
      return zh
        ? {
            title: '建议 1 个 Agent 直做（前端视觉）',
            reason: '看图写页面与 UI 精修交给原生视觉强的模型，减少来回返工。',
            cacheHint: '多轮视觉调整建议保持单会话，不要中途跨厂商切模型。',
          }
        : {
            title: 'Single agent recommended (visual UI)',
            reason: 'Native vision models reduce screenshot-to-UI rework.',
            cacheHint: 'Keep UI polish turns on the same model session.',
          };
    case 'bugfix':
    case 'batch':
      return zh
        ? {
            title: '建议 1 个 Agent 直做（轻量省额）',
            reason: '改动范围小或重复度高，优先选快且省额度的模型直接搞定，留好主力额度。',
            cacheHint: '单步小改无需拆子助手，避免额外启动开销。',
          }
        : {
            title: 'Single agent recommended (fast & light)',
            reason: 'Focused or repetitive work saves flagship quota on fast models.',
            cacheHint: 'No sub-agent split needed for small single-step tasks.',
          };
    default:
      return zh
        ? {
            title: '建议 1 个 Agent 直做（均衡开发）',
            reason: '暂未识别到高风险跨模块协作，单个主力闭环推进效率最高。',
            cacheHint: '若中途扩展为跨前后端大改，再切为多 Agent 分工即可。',
          }
        : {
            title: 'Single agent recommended (balanced)',
            reason: 'No high-risk multi-module split detected; one solid model moves fastest.',
            cacheHint: 'Split into sub-agents only if scope expands across modules.',
          };
  }
}

export function recommendForTask(
  taskText: string,
  candidates: readonly CandidateModelInput[],
  options: { strategy?: AdvisorStrategy; locale?: ModelProfileLocale } = {},
): TaskRecommendationResult {
  const strategy = options.strategy ?? 'balanced';
  const locale = options.locale ?? 'zh-CN';
  const usable = candidates.filter((item) => item.available !== false);
  const intent = classifyTaskIntent(taskText);
  const verdict = verdictMeta(intent, locale);

  const ranked: RankedModelRecommendation[] = usable
    .map((candidate) => {
      const profile = resolveModelProfile(
        candidate.provider,
        candidate.modelId,
        candidate.label,
        locale,
      );
      const { score, matchPercent, quotaAvoided } = scoreCandidate(
        candidate,
        profile,
        intent,
        strategy,
      );
      return {
        candidate,
        profile,
        score,
        matchPercent,
        recommendedEffort: pickEffortForCandidate(candidate, intent, strategy),
        quotaAvoided,
        reason: profile.tagline,
      };
    })
    .sort((a, b) => b.score - a.score);

  const avoided = ranked.filter((item) => item.quotaAvoided);
  if (ranked.length === 0) {
    return {
      intent,
      mode: 'single',
      verdictTitle: verdict.title,
      verdictReason: verdict.reason,
      cacheHint: verdict.cacheHint,
      strategy,
      primary: null,
      alternatives: [],
      roles: [],
      avoided: [],
      runnerUpReason: null,
    };
  }

  if (intent !== 'multi') {
    const primary = ranked[0] ?? null;
    const alternatives = ranked.slice(1, 3);
    const runnerUp = alternatives[0];
    const runnerUpReason =
      primary && runnerUp
        ? locale === 'zh-CN'
          ? `未选 ${runnerUp.candidate.label ?? runnerUp.candidate.modelId}（${runnerUp.matchPercent}%）：${
              runnerUp.quotaAvoided
                ? '当前额度紧张，已自动降权避让。'
                : '在本次任务核心维度或成本权衡上略低于首选。'
            }`
          : `Runner-up ${runnerUp.candidate.label ?? runnerUp.candidate.modelId} (${runnerUp.matchPercent}%): ${
              runnerUp.quotaAvoided
                ? 'deprioritized due to low quota.'
                : 'scored slightly lower for this task profile.'
            }`
        : null;
    return {
      intent,
      mode: 'single',
      verdictTitle: verdict.title,
      verdictReason: verdict.reason,
      cacheHint: verdict.cacheHint,
      strategy,
      primary,
      alternatives,
      roles: [],
      avoided,
      runnerUpReason,
    };
  }

  const healthy = ranked.filter((item) => !item.quotaAvoided);
  const pool = healthy.length > 0 ? healthy : ranked;
  const budgetBias = strategy === 'budget' ? 1 : 0;
  const pickRole = (
    scorer: (entry: RankedModelRecommendation) => number,
    usedKeys: Set<string>,
    avoidFamily?: string,
  ): { entry: RankedModelRecommendation; crossFamily: boolean } => {
    const keyOf = (item: RankedModelRecommendation) =>
      `${item.candidate.provider}:${item.candidate.modelId}`;
    const sorted = [...pool].sort((a, b) => scorer(b) - scorer(a));
    if (avoidFamily !== undefined) {
      const cross = sorted.find(
        (item) => !usedKeys.has(keyOf(item)) && item.profile.family !== avoidFamily,
      );
      if (cross) {
        usedKeys.add(keyOf(cross));
        return { entry: cross, crossFamily: true };
      }
      const crossAllowReuse = sorted.find((item) => item.profile.family !== avoidFamily);
      if (crossAllowReuse) {
        usedKeys.add(keyOf(crossAllowReuse));
        return { entry: crossAllowReuse, crossFamily: true };
      }
    }
    const fresh = sorted.find((item) => !usedKeys.has(keyOf(item))) ?? sorted[0];
    if (!fresh) {
      throw new Error('pickRole called with empty model pool');
    }
    usedKeys.add(keyOf(fresh));
    return {
      entry: fresh,
      crossFamily: avoidFamily !== undefined && fresh.profile.family !== avoidFamily,
    };
  };

  const used = new Set<string>();
  const plannerPick = pickRole(
    (x) =>
      x.profile.scores.logic * 0.65 +
      x.profile.scores.longContext * 0.2 +
      (x.profile.family === 'gemini-orchestrator' ? 18 : 0) +
      budgetBias * (x.profile.scores.speed * 0.35 - x.profile.costTier * 5),
    used,
  );
  const backendPick = pickRole(
    (x) =>
      x.profile.scores.code * 0.72 +
      x.profile.scores.logic * 0.28 +
      budgetBias * (x.profile.scores.speed * 0.2 - x.profile.costTier * 4),
    used,
  );
  const frontendPick = pickRole(
    (x) => x.profile.scores.vision * 0.74 + x.profile.scores.code * 0.26,
    used,
  );
  const reviewerPick = pickRole(
    (x) =>
      x.profile.scores.logic * 0.62 +
      x.profile.scores.code * 0.38 +
      (!budgetBias && x.profile.costTier >= 3 ? 8 : 0),
    used,
    backendPick.entry.profile.family,
  );

  const zh = locale === 'zh-CN';
  const backendLabel = backendPick.entry.candidate.label ?? backendPick.entry.candidate.modelId;
  const roles: MultiAgentRoleAssignment[] = [
    {
      roleKey: 'planner',
      roleTitle: zh ? '总控规划' : 'Planner',
      roleSubtitle: zh ? '拆解需求与边界' : 'Scope & breakdown',
      candidate: plannerPick.entry.candidate,
      profile: plannerPick.entry.profile,
      recommendedEffort: plannerPick.entry.recommendedEffort,
      reason:
        plannerPick.entry.profile.family === 'gemini-orchestrator'
          ? zh
            ? '专项总控模型，擅长任务拆解与协作'
            : 'Dedicated orchestration model'
          : zh
            ? '逻辑与全局规划得分领先'
            : 'Top logic and planning score',
      crossFamilyReview: false,
    },
    {
      roleKey: 'backend',
      roleTitle: zh ? '后端实现' : 'Backend',
      roleSubtitle: zh ? '接口逻辑与单测' : 'API logic & tests',
      candidate: backendPick.entry.candidate,
      profile: backendPick.entry.profile,
      recommendedEffort: backendPick.entry.recommendedEffort,
      reason: zh ? '代码工程与推理稳健' : 'Strong engineering & reasoning',
      crossFamilyReview: false,
    },
    {
      roleKey: 'frontend',
      roleTitle: zh ? '前端视觉' : 'Frontend UI',
      roleSubtitle: zh ? '界面还原与交互' : 'UI layout & polish',
      candidate: frontendPick.entry.candidate,
      profile: frontendPick.entry.profile,
      recommendedEffort: frontendPick.entry.recommendedEffort,
      reason: zh ? '原生视觉与界面还原突出' : 'Best visual & UI capability',
      crossFamilyReview: false,
    },
    {
      roleKey: 'reviewer',
      roleTitle: zh ? '独立审查' : 'Review',
      roleSubtitle: zh ? '边界与风险复核' : 'Edge & risk check',
      candidate: reviewerPick.entry.candidate,
      profile: reviewerPick.entry.profile,
      recommendedEffort: reviewerPick.entry.recommendedEffort,
      reason: reviewerPick.crossFamily
        ? zh
          ? `与后端（${backendLabel}）不同家族，避免盲区共振`
          : `Distinct family from ${backendLabel} to reduce blind spots`
        : zh
          ? '独立会话复核逻辑与边界'
          : 'Independent session review',
      crossFamilyReview: reviewerPick.crossFamily,
    },
  ];

  return {
    intent,
    mode: 'multi',
    verdictTitle: verdict.title,
    verdictReason: verdict.reason,
    cacheHint: verdict.cacheHint,
    strategy,
    primary: plannerPick.entry,
    alternatives: ranked.slice(1, 3),
    roles,
    avoided,
    runnerUpReason: null,
  };
}

export function buildFavoriteTeamPreset(
  candidates: readonly CandidateModelInput[],
  existingFavorites: readonly ExistingFavoriteInput[],
  options: { goal?: TeamPresetGoal; locale?: ModelProfileLocale } = {},
): FavoriteTeamPresetResult {
  const goal = options.goal ?? 'balanced';
  const locale = options.locale ?? 'zh-CN';
  const usable = candidates.filter((item) => item.available !== false);
  const avoided = usable.filter((item) => isQuotaWarn(item.quotaHealth));
  const healthy = usable.filter((item) => !isQuotaWarn(item.quotaHealth));
  const pool = healthy.length > 0 ? healthy : usable;

  const manualByKey = new Map<string, ExistingFavoriteInput>();
  for (const fav of existingFavorites) {
    if (fav.roleNoteSource === 'manual' && fav.roleNote && fav.roleNote.trim() !== '') {
      manualByKey.set(`${fav.provider}:${fav.modelId}`, fav);
    }
  }

  const enriched = pool.map((candidate) => ({
    candidate,
    profile: resolveModelProfile(candidate.provider, candidate.modelId, candidate.label, locale),
  }));

  const used = new Set<string>();
  const keyOf = (item: { candidate: CandidateModelInput }) =>
    `${item.candidate.provider}:${item.candidate.modelId}`;
  const pick = (scorer: (item: (typeof enriched)[number]) => number) => {
    const match = enriched
      .filter((item) => !used.has(keyOf(item)))
      .sort((a, b) => scorer(b) - scorer(a))[0];
    if (match) used.add(keyOf(match));
    return match ?? null;
  };

  const zh = locale === 'zh-CN';
  type SlotSpec = {
    slotLabel: string;
    autoNote: string;
    intent: TaskIntentKind;
    strategy: AdvisorStrategy;
    scorer: (item: (typeof enriched)[number]) => number;
  };

  const slots: SlotSpec[] =
    goal === 'saver'
      ? [
          {
            slotLabel: zh ? '首选 · 省额日常' : 'Primary · Saver',
            autoNote: zh
              ? '日常快改、单测与文档（省额首选）'
              : 'Daily fast edits & tests (quota saver)',
            intent: 'bugfix',
            strategy: 'budget',
            scorer: (x) =>
              x.profile.scores.speed * 0.6 + x.profile.scores.code * 0.4 - x.profile.costTier * 8,
          },
          {
            slotLabel: zh ? '核心代码' : 'Core Code',
            autoNote: zh ? '常规后端逻辑与 Bug 排查主力' : 'Backend logic and bug fixes',
            intent: 'general',
            strategy: 'balanced',
            scorer: (x) =>
              x.profile.scores.code * 0.7 + x.profile.scores.logic * 0.3 - x.profile.costTier * 3,
          },
          {
            slotLabel: zh ? '前端视觉' : 'Frontend UI',
            autoNote: zh ? '看设计稿还原前端 UI 与样式' : 'Visual UI & layout tweaks',
            intent: 'frontend',
            strategy: 'balanced',
            scorer: (x) => x.profile.scores.vision * 0.8 + x.profile.scores.code * 0.2,
          },
          {
            slotLabel: zh ? '疑难升级' : 'Escalation',
            autoNote: zh ? '仅复杂规划与高风险审查时升级' : 'Escalate for planning & strict review',
            intent: 'multi',
            strategy: 'quality',
            scorer: (x) => x.profile.scores.logic * 0.75 + x.profile.scores.code * 0.25,
          },
        ]
      : goal === 'frontend'
        ? [
            {
              slotLabel: zh ? '首选 · 前端视觉' : 'Primary · UI',
              autoNote: zh
                ? '看截图还原页面与前端交互（首选）'
                : 'Screenshot-to-UI & frontend craft',
              intent: 'frontend',
              strategy: 'balanced',
              scorer: (x) => x.profile.scores.vision * 0.72 + x.profile.scores.code * 0.28,
            },
            {
              slotLabel: zh ? '后端配合' : 'Backend',
              autoNote: zh ? '后端接口、权限逻辑与 Bug 排查' : 'API logic and bug fixes',
              intent: 'general',
              strategy: 'balanced',
              scorer: (x) => x.profile.scores.code * 0.65 + x.profile.scores.logic * 0.35,
            },
            {
              slotLabel: zh ? '规划审查' : 'Plan & Review',
              autoNote: zh ? '复杂需求拆解与独立交叉审查' : 'Task breakdown & review',
              intent: 'multi',
              strategy: 'quality',
              scorer: (x) => x.profile.scores.logic * 0.7 + x.profile.scores.longContext * 0.3,
            },
            {
              slotLabel: zh ? '轻量快改' : 'Quick Edits',
              autoNote: zh ? '改文案、调间距与轻量整理' : 'Copy tweaks and quick cleanup',
              intent: 'bugfix',
              strategy: 'budget',
              scorer: (x) =>
                x.profile.scores.speed * 0.75 +
                x.profile.scores.vision * 0.25 -
                x.profile.costTier * 4,
            },
          ]
        : [
            {
              slotLabel: zh ? '首选 · 规划主控' : 'Primary · Plan',
              autoNote: zh ? '复杂架构规划、拆解与审查（首选）' : 'Architecture, planning & review',
              intent: 'multi',
              strategy: 'quality',
              scorer: (x) =>
                x.profile.scores.logic * 0.55 +
                x.profile.scores.code * 0.3 +
                x.profile.scores.longContext * 0.15 +
                (x.profile.family === 'gemini-orchestrator' ? 14 : 0),
            },
            {
              slotLabel: zh ? '后端实现' : 'Backend',
              autoNote: zh ? '日常后端开发与复杂 Bug 排查主力' : 'Backend code & debugging driver',
              intent: 'general',
              strategy: 'balanced',
              scorer: (x) =>
                x.profile.scores.code * 0.7 + x.profile.scores.logic * 0.3 - x.profile.costTier * 2,
            },
            {
              slotLabel: zh ? '前端视觉' : 'Frontend UI',
              autoNote: zh ? '看截图还原前端 UI 与视觉微调' : 'Screenshot-to-UI & visual polish',
              intent: 'frontend',
              strategy: 'balanced',
              scorer: (x) => x.profile.scores.vision * 0.76 + x.profile.scores.code * 0.24,
            },
            {
              slotLabel: zh ? '轻量省额' : 'Quota Saver',
              autoNote: zh ? '改文案、补单测与批处理（省额度）' : 'Copy tweaks, tests & bulk tasks',
              intent: 'bugfix',
              strategy: 'budget',
              scorer: (x) => x.profile.scores.speed * 0.75 - x.profile.costTier * 5,
            },
          ];

  const items: FavoriteTeamPresetItem[] = [];
  let preservedManualCount = 0;

  for (const slot of slots) {
    const picked = pick(slot.scorer);
    if (!picked) break;
    const key = keyOf(picked);
    const manual = manualByKey.get(key);
    const preservedManual = manual !== undefined;
    if (preservedManual) preservedManualCount += 1;
    items.push({
      provider: picked.candidate.provider,
      modelId: picked.candidate.modelId,
      label: picked.candidate.label ?? picked.candidate.modelId,
      thinkingLevel:
        manual?.thinkingLevel ??
        pickEffortForCandidate(picked.candidate, slot.intent, slot.strategy),
      ...(manual?.serviceTier != null ? { serviceTier: manual.serviceTier } : {}),
      roleNote: preservedManual ? (manual.roleNote ?? slot.autoNote) : slot.autoNote,
      roleNoteSource: preservedManual ? 'manual' : 'auto',
      preservedManual,
      slotLabel: slot.slotLabel,
      profile: picked.profile,
      quotaHealth: picked.candidate.quotaHealth ?? 'unknown',
    });
  }

  return {
    goal,
    items,
    avoided,
    preservedManualCount,
  };
}
