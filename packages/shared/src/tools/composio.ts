import { z } from 'zod';
import { mcpConnectorRecordSchema } from './mcp-connector.js';

export const COMPOSIO_CATALOG_ID = 'composio';

export const composioToolkitSlugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,62}$/, 'toolkit slug is lowercase letters, digits, - and _')
  .refine((slug) => !slug.includes('__'), 'toolkit slug cannot hold a double underscore');

export const composioKeyBodySchema = z.object({
  apiKey: z
    .string()
    .trim()
    .min(8, 'the Composio key is too short')
    .max(512, 'the Composio key is too long')
    .regex(/^[^\p{Cc}]+$/u, 'the Composio key holds a control character'),
});
export type ComposioKeyBody = z.infer<typeof composioKeyBodySchema>;

export const composioConfiguredSchema = z.object({ configured: z.boolean() });
export type ComposioConfigured = z.infer<typeof composioConfiguredSchema>;

export const composioToolkitSchema = z.object({
  slug: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  logoUrl: z.string().nullable(),
  noAuth: z.boolean(),
  toolsCount: z.number().int().nullable(),
  category: z.string().optional(),
});
export type ComposioToolkit = z.infer<typeof composioToolkitSchema>;

export const composioAppSchema = z.object({
  slug: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  logoUrl: z.string().nullable(),
  noAuth: z.boolean(),
  toolsCount: z.number().int().nullable(),
  connector: mcpConnectorRecordSchema.nullable(),
});
export type ComposioApp = z.infer<typeof composioAppSchema>;

export const composioAppsSchema = z.object({
  configured: z.boolean(),
  apps: z.array(composioAppSchema),
});
export type ComposioApps = z.infer<typeof composioAppsSchema>;

export const composioConnectBodySchema = z.object({
  slug: composioToolkitSlugSchema,
  label: z.string().trim().min(1).max(80).optional(),
});
export type ComposioConnectBody = z.infer<typeof composioConnectBodySchema>;

export const composioAuthorizeResponseSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('connected'),
    connector: mcpConnectorRecordSchema,
  }),
  z.object({
    status: z.literal('redirect'),
    authorizationUrl: z.string(),
    connector: mcpConnectorRecordSchema,
  }),
]);
export type ComposioAuthorizeResponse = z.infer<typeof composioAuthorizeResponseSchema>;
