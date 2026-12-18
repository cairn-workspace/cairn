import {
  DEFAULT_ANTIGRAVITY_MODELS,
  DEFAULT_CLAUDE_CODE_MODELS,
  DEFAULT_DEVIN_MODELS,
} from './model-source.js';

const BUILTIN_MODEL_NAMES = new Map<string, string>(
  [...DEFAULT_CLAUDE_CODE_MODELS, ...DEFAULT_DEVIN_MODELS, ...DEFAULT_ANTIGRAVITY_MODELS].map(
    (model) => [model.id, model.name],
  ),
);

const CLAUDE_FAMILY_RE =
  /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d+))?(?:-(thinking))?(?:-\d{8})?(?:\[1m\])?$/i;
const SWE_MODEL_RE =
  /^swe-(\d+)(?:[.-](\d+))?(?:-(flash))?(?:-(?:none|off|minimal|low|medium|high|xhigh|max))?$/i;
const DEEPSEEK_V_RE = /^deepseek-v(\d+(?:\.\d+)?)(?:-(flash|chat|reasoner))?$/i;
const HY_MODEL_RE = /^hy(\d+(?:\.\d+)?)(?:[-_]?(flash|std))?(?:[-_](free))?$/i;
const FREE_MODEL_ID_SUFFIX_RE = /[-_:]free$/i;
const HAS_FREE_LABEL_RE = /(?:^|[\s\-_:(/[（])free(?:$|[\s\-_:)/\]）])|免费/i;

function titleWord(word: string): string {
  return word.length === 0 ? '' : `${word.slice(0, 1).toUpperCase()}${word.slice(1).toLowerCase()}`;
}

export function parseModelKey(raw: string): { provider: string | null; modelId: string } {
  const slash = raw.indexOf('/');
  if (slash <= 0) return { provider: null, modelId: raw };
  return { provider: raw.slice(0, slash), modelId: raw.slice(slash + 1) };
}

export function normalizeModelDisplayName(rawOrId: string, rawName?: string | null): string {
  const id = rawOrId.trim();
  const { modelId } = parseModelKey(id);
  const candidate = rawName?.trim() ?? '';
  const base = candidate !== '' ? candidate : id;
  if (base === '') return '';
  if (FREE_MODEL_ID_SUFFIX_RE.test(modelId) && !HAS_FREE_LABEL_RE.test(base)) {
    return `${base} Free`;
  }
  return base;
}

export function formatModelDisplayName(rawOrId: string): string {
  const { modelId } = parseModelKey(rawOrId);
  const builtin = BUILTIN_MODEL_NAMES.get(modelId);
  if (builtin !== undefined) return builtin;

  const bareId = modelId.includes('/')
    ? modelId.slice(modelId.lastIndexOf('/') + 1) || modelId
    : modelId;

  const swe = SWE_MODEL_RE.exec(bareId);
  if (swe !== null) {
    const version = swe[2] !== undefined ? `${swe[1]}.${swe[2]}` : swe[1];
    const flash = swe[3] !== undefined ? ' Flash' : '';
    return `SWE-${version}${flash}`;
  }

  const claude = CLAUDE_FAMILY_RE.exec(bareId);
  if (claude !== null) {
    const family = titleWord(claude[1] ?? '');
    const version = claude[3] !== undefined ? `${claude[2]}.${claude[3]}` : claude[2];
    const thinking = claude[4] !== undefined ? ' (Thinking)' : '';
    return `Claude ${family} ${version}${thinking}`;
  }

  const deepseek = DEEPSEEK_V_RE.exec(bareId);
  if (deepseek !== null) {
    const suffix = deepseek[2] !== undefined ? ` ${titleWord(deepseek[2])}` : '';
    return `DeepSeek V${deepseek[1]}${suffix}`;
  }

  const hy = HY_MODEL_RE.exec(bareId);
  if (hy !== null) {
    const variant = hy[2]?.toLowerCase() === 'flash' ? ' flash' : '';
    const free = hy[3] !== undefined ? ' Free' : '';
    return `Hy${hy[1]}${variant}${free}`;
  }

  if (bareId === 'deepseek-chat') return 'DeepSeek Chat';
  if (bareId === 'deepseek-reasoner') return 'DeepSeek Reasoner';

  return modelId;
}
