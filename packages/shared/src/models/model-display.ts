import {
  DEFAULT_ANTIGRAVITY_MODELS,
  DEFAULT_CLAUDE_CODE_MODELS,
  DEFAULT_DEVIN_MODELS,
} from './model-source.js';

export interface ModelPricingLike {
  readonly free?: boolean | null;
  readonly tier?: string | null;
  readonly input?: number | null;
  readonly output?: number | null;
}

export interface ModelFreeMetaExtension {
  readonly free?: boolean | null;
  readonly isFree?: boolean | null;
  readonly tier?: string | null;
  readonly credits?: string | number | null;
}

export interface ModelFreeMetadata {
  readonly free?: boolean | null;
  readonly isFree?: boolean | null;
  readonly pricing?: ModelPricingLike | null;
  readonly tier?: string | null;
  readonly description?: string | null;
  readonly credits?: string | number | null;
  readonly _meta?: ModelFreeMetaExtension | null;
}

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
const HY_MODEL_RE = /^hy(\d+(?:\.\d+)?)(?:[-_]?(flash|std))?(?:[-_:](free|paid))?$/i;
const HUNYUAN_MODEL_RE = /^hunyuan[-_]?(\d+(?:\.\d+)?)(?:[-_]?(flash|std))?(?:[-_:](free|paid))?$/i;
const FREE_MODEL_ID_SUFFIX_RE = /[-_:]free$/i;
const PAID_MODEL_ID_SUFFIX_RE = /[-_:]paid$/i;
const CREDITS_COST_RE = /(?:^|[\s(])(?:x[ \t]*)?(\d+(?:\.\d+)?)[ \t]*credits?(?:$|[\s),.;])/i;
const HAS_FREE_LABEL_RE = /(?:^|[\s\-_:(/[（])free(?:$|[\s\-_:)/\]）])|免费/i;
const HAS_PAID_LABEL_RE = /(?:^|[\s\-_:(/[（])paid(?:$|[\s\-_:)/\]）])|付费/i;

function titleWord(word: string): string {
  return word.length === 0 ? '' : `${word.slice(0, 1).toUpperCase()}${word.slice(1).toLowerCase()}`;
}

function parseCreditsCost(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const match = CREDITS_COST_RE.exec(raw);
  if (match === null || match[1] === undefined) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function creditsCostOf(metadata?: ModelFreeMetadata | null): number | null {
  if (metadata === null || metadata === undefined) return null;
  for (const candidate of [metadata._meta?.credits, metadata.credits, metadata.description]) {
    const cost = parseCreditsCost(candidate);
    if (cost !== null) return cost;
  }
  return null;
}

function isExplicitNonFree(metadata?: ModelFreeMetadata | null): boolean {
  if (metadata === null || metadata === undefined) return false;
  return (
    metadata.free === false ||
    metadata.isFree === false ||
    metadata.pricing?.free === false ||
    metadata._meta?.free === false ||
    metadata._meta?.isFree === false
  );
}

export function isFreeModelMetadata(metadata?: ModelFreeMetadata | null): boolean {
  if (metadata === null || metadata === undefined) return false;
  if (isExplicitNonFree(metadata)) return false;
  if (
    metadata.free === true ||
    metadata.isFree === true ||
    metadata._meta?.free === true ||
    metadata._meta?.isFree === true
  ) {
    return true;
  }
  if (
    typeof metadata._meta?.tier === 'string' &&
    metadata._meta.tier.trim().toLowerCase() === 'free'
  ) {
    return true;
  }
  if (metadata.pricing?.free === true) return true;
  if (
    typeof metadata.pricing?.tier === 'string' &&
    metadata.pricing.tier.trim().toLowerCase() === 'free'
  ) {
    return true;
  }
  if (typeof metadata.tier === 'string' && metadata.tier.trim().toLowerCase() === 'free') {
    return true;
  }
  if (
    typeof metadata.pricing?.input === 'number' &&
    typeof metadata.pricing?.output === 'number' &&
    metadata.pricing.input === 0 &&
    metadata.pricing.output === 0
  ) {
    return true;
  }
  if (creditsCostOf(metadata) === 0) return true;
  return false;
}

export function isFreeModel(
  rawOrId: string,
  rawName?: string | null,
  metadata?: ModelFreeMetadata | null,
): boolean {
  if (isExplicitNonFree(metadata)) return false;
  if (isFreeModelMetadata(metadata)) return true;
  const { modelId } = parseModelKey(rawOrId.trim());
  if (FREE_MODEL_ID_SUFFIX_RE.test(modelId)) return true;
  const trimmedName = rawName?.trim() ?? '';
  if (trimmedName !== '' && HAS_FREE_LABEL_RE.test(trimmedName)) return true;
  return false;
}

export function stripFreeModelLabel(label: string): string {
  const trimmed = label.trim();
  if (trimmed === '') return '';
  const end = trimmed.length;
  const last = trimmed[end - 1];
  if (last === ')' || last === ']' || last === '）') {
    const open = last === ')' ? '(' : last === ']' ? '[' : '（';
    const openIdx = trimmed.lastIndexOf(open, end - 2);
    if (openIdx >= 0) {
      const inner = trimmed
        .slice(openIdx + 1, end - 1)
        .trim()
        .toLowerCase();
      if (inner === 'free' || inner === '免费') {
        const stripped = trimmed.slice(0, openIdx).trim();
        return stripped !== '' ? stripped : trimmed;
      }
    }
  }
  const lower = trimmed.toLowerCase();
  for (const suffix of ['free', '免费']) {
    if (lower.endsWith(suffix)) {
      const beforeIdx = trimmed.length - suffix.length;
      if (beforeIdx > 0) {
        const sep = trimmed[beforeIdx - 1] ?? '';
        const isValidSep =
          suffix === 'free'
            ? /\s/.test(sep) || sep === '-' || sep === '_' || sep === ':'
            : /\s/.test(sep);
        if (isValidSep) {
          const stripped = trimmed.slice(0, beforeIdx - 1).trim();
          return stripped !== '' ? stripped : trimmed;
        }
      }
    }
  }
  return trimmed;
}

export function parseModelKey(raw: string): { provider: string | null; modelId: string } {
  const slash = raw.indexOf('/');
  if (slash <= 0) return { provider: null, modelId: raw };
  return { provider: raw.slice(0, slash), modelId: raw.slice(slash + 1) };
}

export function normalizeModelDisplayName(
  rawOrId: string,
  rawName?: string | null,
  metadata?: ModelFreeMetadata | null,
): string {
  const id = rawOrId.trim();
  const { modelId } = parseModelKey(id);
  const candidate = rawName?.trim() ?? '';
  const isRawIdCandidate =
    candidate === '' ||
    candidate.toLowerCase() === id.toLowerCase() ||
    candidate.toLowerCase() === modelId.toLowerCase();
  const formattedFromId = isRawIdCandidate && id !== '' ? formatModelDisplayName(id, metadata) : '';
  const base =
    isRawIdCandidate &&
    formattedFromId !== '' &&
    formattedFromId !== modelId &&
    formattedFromId !== id
      ? formattedFromId
      : candidate !== ''
        ? candidate
        : id;
  if (base === '') return '';
  const flaggedFree =
    !isExplicitNonFree(metadata) &&
    (isFreeModelMetadata(metadata) || FREE_MODEL_ID_SUFFIX_RE.test(modelId));
  if (flaggedFree && !HAS_FREE_LABEL_RE.test(base)) {
    return `${base} Free`;
  }
  const flaggedPaid = !flaggedFree && PAID_MODEL_ID_SUFFIX_RE.test(modelId);
  if (flaggedPaid && !HAS_PAID_LABEL_RE.test(base)) {
    return `${base} Paid`;
  }
  return base;
}

function appendMetadataFree(label: string, metadata?: ModelFreeMetadata | null): string {
  if (isFreeModelMetadata(metadata) && !HAS_FREE_LABEL_RE.test(label)) {
    return `${label} Free`;
  }
  return label;
}

export function formatModelDisplayName(
  rawOrId: string,
  metadata?: ModelFreeMetadata | null,
): string {
  const { modelId } = parseModelKey(rawOrId);
  const builtin = BUILTIN_MODEL_NAMES.get(modelId);
  if (builtin !== undefined) return appendMetadataFree(builtin, metadata);

  const bareId = modelId.includes('/')
    ? modelId.slice(modelId.lastIndexOf('/') + 1) || modelId
    : modelId;

  const swe = SWE_MODEL_RE.exec(bareId);
  if (swe !== null) {
    const version = swe[2] !== undefined ? `${swe[1]}.${swe[2]}` : swe[1];
    const flash = swe[3] !== undefined ? ' Flash' : '';
    return appendMetadataFree(`SWE-${version}${flash}`, metadata);
  }

  const claude = CLAUDE_FAMILY_RE.exec(bareId);
  if (claude !== null) {
    const family = titleWord(claude[1] ?? '');
    const version = claude[3] !== undefined ? `${claude[2]}.${claude[3]}` : claude[2];
    const thinking = claude[4] !== undefined ? ' (Thinking)' : '';
    return appendMetadataFree(`Claude ${family} ${version}${thinking}`, metadata);
  }

  const deepseek = DEEPSEEK_V_RE.exec(bareId);
  if (deepseek !== null) {
    const suffix = deepseek[2] !== undefined ? ` ${titleWord(deepseek[2])}` : '';
    return appendMetadataFree(`DeepSeek V${deepseek[1]}${suffix}`, metadata);
  }

  const hy = HY_MODEL_RE.exec(bareId);
  if (hy !== null) {
    const variant = hy[2]?.toLowerCase() === 'flash' ? ' flash' : '';
    const tierSuffix = hy[3]?.toLowerCase();
    const tier =
      tierSuffix === 'paid'
        ? ' Paid'
        : !isExplicitNonFree(metadata) && (tierSuffix === 'free' || isFreeModelMetadata(metadata))
          ? ' Free'
          : '';
    return `Hy${hy[1]}${variant}${tier}`;
  }

  const hunyuan = HUNYUAN_MODEL_RE.exec(bareId);
  if (hunyuan !== null) {
    const variant = hunyuan[2]?.toLowerCase() === 'flash' ? ' Flash' : '';
    const tierSuffix = hunyuan[3]?.toLowerCase();
    const tier =
      tierSuffix === 'paid'
        ? ' Paid'
        : !isExplicitNonFree(metadata) && (tierSuffix === 'free' || isFreeModelMetadata(metadata))
          ? ' Free'
          : '';
    return `Hunyuan ${hunyuan[1]}${variant}${tier}`;
  }

  if (bareId === 'deepseek-chat') return appendMetadataFree('DeepSeek Chat', metadata);
  if (bareId === 'deepseek-reasoner') return appendMetadataFree('DeepSeek Reasoner', metadata);

  return appendMetadataFree(modelId, metadata);
}
