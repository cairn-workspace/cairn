import {
  HARNESS_MCP_LOADING_TIERS,
  type HarnessMcpLoadingTier,
  type HarnessRuntime,
  harnessRuntimeSchema,
  type MachineAccountUsageWindow,
} from '@cairn/shared';

export interface HarnessSlotCapabilities {
  readonly nativeSideQuestion: boolean;
  readonly supportsModelSelection: boolean;
  readonly supportsAccountIsolation: boolean;
  readonly mcpLoadingTier: HarnessMcpLoadingTier;
}

export interface HarnessSlotInput<TRaw = unknown, TNormalized = unknown> {
  readonly id: HarnessRuntime;
  readonly capabilities: HarnessSlotCapabilities;
  readonly quotaNormalizer: (raw: unknown) => readonly MachineAccountUsageWindow[];
  readonly preambleFallback: (prompt: string) => string;
  readonly translator: (raw: TRaw) => TNormalized;
}

export interface HarnessSlotDefinition<TRaw = unknown, TNormalized = unknown>
  extends HarnessSlotInput<TRaw, TNormalized> {}

export function defineHarness<TRaw = unknown, TNormalized = unknown>(
  spec: HarnessSlotInput<TRaw, TNormalized>,
): HarnessSlotDefinition<TRaw, TNormalized> {
  const parsedId = harnessRuntimeSchema.safeParse(spec.id);
  if (!parsedId.success) {
    throw new Error(`defineHarness received unknown harness id: ${String(spec.id)}`);
  }
  if (!HARNESS_MCP_LOADING_TIERS.includes(spec.capabilities.mcpLoadingTier)) {
    throw new Error(
      `defineHarness(${parsedId.data}) received invalid mcpLoadingTier: ${String(spec.capabilities.mcpLoadingTier)}`,
    );
  }
  if (typeof spec.capabilities.nativeSideQuestion !== 'boolean') {
    throw new Error(
      `defineHarness(${parsedId.data}) requires boolean capabilities.nativeSideQuestion`,
    );
  }
  if (typeof spec.quotaNormalizer !== 'function') {
    throw new Error(`defineHarness(${parsedId.data}) requires quotaNormalizer function`);
  }
  if (typeof spec.preambleFallback !== 'function') {
    throw new Error(`defineHarness(${parsedId.data}) requires preambleFallback function`);
  }
  if (typeof spec.translator !== 'function') {
    throw new Error(`defineHarness(${parsedId.data}) requires translator function`);
  }
  return Object.freeze({
    id: parsedId.data,
    capabilities: Object.freeze({ ...spec.capabilities }),
    quotaNormalizer: spec.quotaNormalizer,
    preambleFallback: spec.preambleFallback,
    translator: spec.translator,
  });
}
