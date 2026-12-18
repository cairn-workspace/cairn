import {
  MODEL_SOURCE_RUNTIME_LABELS,
  type ModelSourceRuntime,
  type TodoExecution,
} from '@cairn/shared';
import { modelNameFor } from '../components/model-name.js';
import type { ModelOption } from '../fixtures/records.js';
import { OAR_BRAND_ASSETS } from '../icons/oar-brands.js';

export interface TaskExecutionDisplay {
  modelId: string | null;
  provider: string | null;
  runtime: string | null;
  machineId: string | null;
  modelLabel: string | null;
  harnessLabel: string | null;
  summary: string | null;
  harnessDistinctFromModel: boolean;
}

export function harnessDisplayLabel(runtime: string | null | undefined): string | null {
  if (runtime == null) return null;
  const trimmed = runtime.trim();
  if (trimmed === '') return null;
  if (trimmed === 'pi') return 'Pi';
  const known = MODEL_SOURCE_RUNTIME_LABELS[trimmed as ModelSourceRuntime];
  if (known !== undefined) return known;
  const brand = OAR_BRAND_ASSETS[trimmed.toLowerCase()];
  if (brand !== undefined) return brand.name;
  return trimmed;
}

export function taskExecutionDisplay(
  execution: TodoExecution | null | undefined,
  options: readonly ModelOption[] = [],
): TaskExecutionDisplay | null {
  if (execution == null) return null;
  const modelId = execution.modelId?.trim() || null;
  const provider = execution.provider?.trim() || null;
  const runtime = execution.runtime?.trim() || null;
  const machineId = execution.machineId?.trim() || null;
  const modelLabel = modelId !== null ? modelNameFor({ modelId, provider }, options) : null;
  const harnessLabel = harnessDisplayLabel(runtime);
  if (modelLabel === null && harnessLabel === null && machineId === null) return null;
  const harnessDistinctFromModel =
    harnessLabel !== null &&
    (modelLabel === null || modelLabel.toLowerCase() !== harnessLabel.toLowerCase());
  const summaryParts = [modelLabel, harnessDistinctFromModel ? harnessLabel : null].filter(
    (part): part is string => part !== null,
  );
  return {
    modelId,
    provider,
    runtime,
    machineId,
    modelLabel,
    harnessLabel,
    summary: summaryParts.length > 0 ? summaryParts.join(' · ') : null,
    harnessDistinctFromModel,
  };
}
