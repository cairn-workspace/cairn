import { z } from 'zod';

export const WORKSPACE_CHECKOUT_STREAM_TYPE = 'workspace_checkout';

export const workspaceCheckoutSchema = z.object({
  branch: z.string(),
  baseBranch: z.string().nullable(),
  cwd: z.string().nullable(),
  status: z.enum(['ok', 'failed']),
  reason: z.string().nullable(),
  reused: z.boolean().optional(),
});
export type WorkspaceCheckout = z.infer<typeof workspaceCheckoutSchema>;

export function formatWorkspaceCheckoutLine(checkout: WorkspaceCheckout): string {
  const base =
    checkout.baseBranch !== null && checkout.baseBranch !== ''
      ? ` base=${checkout.baseBranch}`
      : '';
  if (checkout.status === 'failed') {
    const reason =
      checkout.reason !== null && checkout.reason !== '' ? ` reason=${checkout.reason}` : '';
    return `Workspace checkout failed: branch=${checkout.branch}${base}${reason}`;
  }
  const cwd = checkout.cwd !== null && checkout.cwd !== '' ? ` cwd=${checkout.cwd}` : '';
  const reused = checkout.reused === true ? ' reused=true' : '';
  return `Workspace checkout: branch=${checkout.branch}${base}${cwd}${reused}`;
}

export function workspaceCheckoutStreamPayload(
  checkout: WorkspaceCheckout,
): Record<string, unknown> {
  const clean = workspaceCheckoutSchema.parse(checkout);
  return {
    type: WORKSPACE_CHECKOUT_STREAM_TYPE,
    name: 'workspace_checkout',
    title: 'Workspace checkout',
    stage: 'ended',
    result: clean.status,
    output: clean,
    text: formatWorkspaceCheckoutLine(clean),
  };
}

export function workspaceCheckoutOfStreamPayload(payload: unknown): WorkspaceCheckout | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const object = payload as { type?: unknown; output?: unknown };
  if (object.type !== WORKSPACE_CHECKOUT_STREAM_TYPE) return null;
  const parsed = workspaceCheckoutSchema.safeParse(object.output);
  return parsed.success ? parsed.data : null;
}
