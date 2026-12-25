import { z } from 'zod';

export const TRACING_CONFIG_SECRET = 'tracing.config';
export const TRACING_KEY_SECRET = 'tracing.key';

export const tracingServiceSchema = z.enum(['langfuse', 'otlp']);
export type TracingService = z.infer<typeof tracingServiceSchema>;

export const tracingConnectionSchema = z.object({
  service: tracingServiceSchema,
  address: z.string().trim().min(1).max(2048),
  publicKey: z.string().trim().max(512).optional(),
  key: z.string().trim().max(4096).optional(),
});
export type TracingConnection = z.infer<typeof tracingConnectionSchema>;

export const tracingUpdateBodySchema = z.object({
  enabled: z.boolean().optional(),
  connection: tracingConnectionSchema.nullable().optional(),
});
export type TracingUpdateBody = z.infer<typeof tracingUpdateBodySchema>;

export const tracingDeliverySchema = z.object({
  at: z.number().int().nonnegative(),
  error: z.string().nullable(),
});
export type TracingDelivery = z.infer<typeof tracingDeliverySchema>;

export const tracingSettingsSchema = z.object({
  managedByEnvironment: z.boolean(),
  enabled: z.boolean(),
  service: tracingServiceSchema,
  address: z.string().nullable(),
  publicKey: z.string().nullable(),
  hasKey: z.boolean(),
  headerNames: z.array(z.string()),
  lastDelivery: tracingDeliverySchema.nullable(),
});
export type TracingSettings = z.infer<typeof tracingSettingsSchema>;

export const tracingTestResponseSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number().int().nonnegative(),
  problem: z.enum(['unreachable', 'refused', 'answer']).optional(),
  detail: z.string().optional(),
  projectName: z.string().optional(),
});
export type TracingTestResponse = z.infer<typeof tracingTestResponseSchema>;

const LANGFUSE_OTLP_PATH = '/api/public/otel';

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

export function langfuseBaseAddress(address: string): string {
  let base = stripTrailingSlashes(address.trim());
  if (base.endsWith('/v1/traces')) base = base.slice(0, -'/v1/traces'.length);
  if (base.endsWith(LANGFUSE_OTLP_PATH)) base = base.slice(0, -LANGFUSE_OTLP_PATH.length);
  return stripTrailingSlashes(base);
}

export function tracingEndpoint(service: TracingService, address: string): string {
  return service === 'langfuse'
    ? `${langfuseBaseAddress(address)}${LANGFUSE_OTLP_PATH}`
    : address.trim();
}

export function sameTracingHost(left: string, right: string): boolean {
  if (!URL.canParse(left) || !URL.canParse(right)) return false;
  return new URL(left).origin === new URL(right).origin;
}

export function tracingRedactionValues(name: string, value: string): string[] {
  if (name !== TRACING_KEY_SECRET) return [];
  return value.split(',').flatMap((pair) => {
    const separator = pair.indexOf('=');
    if (separator <= 0) return [];
    const header = pair.slice(separator + 1).trim();
    const credential = header.slice(header.lastIndexOf(' ') + 1);
    return [header, credential].filter((item) => item.length >= 8);
  });
}
