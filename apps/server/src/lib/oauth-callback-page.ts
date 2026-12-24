import { CAIRN_HEADERS } from '@cairn/shared';

export type OAuthCallbackKind = 'github-connection' | 'mcp-connector' | 'providers';
export type OAuthCallbackReason = 'denied' | 'state' | 'exchange' | 'conflict';

export interface OAuthCallbackPageInput {
  status: 'connected' | 'error';
  kind?: OAuthCallbackKind | undefined;
  reason?: OAuthCallbackReason | undefined;
  connectorId?: string | undefined;
  providerError?: string | undefined;
  providerErrorDescription?: string | undefined;
}

const MAX_PROVIDER_DETAIL_LEN = 200;

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function normalizeDetail(value: string | undefined): string | null {
  if (value === undefined) return null;
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (collapsed === '') return null;
  return collapsed.length > MAX_PROVIDER_DETAIL_LEN
    ? `${collapsed.slice(0, MAX_PROVIDER_DETAIL_LEN - 1)}…`
    : collapsed;
}

function kindLabel(kind: OAuthCallbackKind): string {
  if (kind === 'github-connection') return 'GitHub';
  if (kind === 'mcp-connector') return 'MCP server';
  return 'Provider';
}

function reasonMessage(reason: OAuthCallbackReason | undefined): string {
  switch (reason) {
    case 'denied':
      return 'Authorization was cancelled or denied before completion.';
    case 'state':
      return 'This authorization session is invalid or expired. Please start again from Cairn.';
    case 'conflict':
      return 'This connection conflicts with an existing configuration in Cairn.';
    default:
      return 'Authorization could not be completed during token exchange. Please try again from Cairn.';
  }
}

export function formatOAuthProviderDetail(
  providerError: string | undefined,
  providerErrorDescription: string | undefined,
): string | null {
  const parts = [normalizeDetail(providerError), normalizeDetail(providerErrorDescription)].filter(
    (part): part is string => part !== null,
  );
  return parts.length > 0 ? parts.join(': ') : null;
}

function buildDeepLink(
  input: OAuthCallbackPageInput,
  resolvedKind: OAuthCallbackKind,
  detailText: string | null,
): string {
  const params = new URLSearchParams();
  params.set('status', input.status);
  params.set('kind', resolvedKind);
  if (input.status === 'connected' && input.connectorId !== undefined && input.connectorId !== '') {
    params.set('connector', input.connectorId);
  }
  if (input.status === 'error' && input.reason !== undefined) {
    params.set('reason', input.reason);
  }
  if (input.status === 'error' && detailText !== null) {
    params.set('detail', detailText);
  }
  return `cairn://oauth/complete?${params.toString()}`;
}

export function oauthCallbackHeaders(input: OAuthCallbackPageInput): Record<string, string> {
  const resolvedKind: OAuthCallbackKind = input.kind ?? 'providers';
  const headers: Record<string, string> = {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy':
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    [CAIRN_HEADERS.oauthStatus]: input.status,
    [CAIRN_HEADERS.oauthKind]: resolvedKind,
  };
  if (input.status === 'error' && input.reason !== undefined) {
    headers[CAIRN_HEADERS.oauthReason] = input.reason;
  }
  if (input.status === 'connected' && input.connectorId !== undefined && input.connectorId !== '') {
    headers[CAIRN_HEADERS.oauthConnector] = input.connectorId;
  }
  return headers;
}

export function renderOAuthCallbackHtml(input: OAuthCallbackPageInput): string {
  const resolvedKind: OAuthCallbackKind = input.kind ?? 'providers';
  const label = kindLabel(resolvedKind);
  const connected = input.status === 'connected';
  const title = connected ? `${label} connected` : `${label} authorization failed`;
  const summary = connected
    ? 'You can close this window and return to Cairn. The app will refresh automatically.'
    : reasonMessage(input.reason);
  const detailText = connected
    ? null
    : formatOAuthProviderDetail(input.providerError, input.providerErrorDescription);
  const deepLink = buildDeepLink(input, resolvedKind, detailText);
  const reasonAttr =
    !connected && input.reason !== undefined
      ? ` data-oauth-reason="${escapeHtml(input.reason)}"`
      : '';
  const connectorAttr =
    connected && input.connectorId !== undefined && input.connectorId !== ''
      ? ` data-oauth-connector="${escapeHtml(input.connectorId)}"`
      : '';
  const detailHtml =
    detailText !== null
      ? `
      <p class="detail">Details: ${escapeHtml(detailText)}</p>`
      : '';

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(title)} — Cairn</title>
    <style>
      :root { color-scheme: light dark; }
      body { font-family: system-ui, -apple-system, sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: #0f1115; color: #f3f4f6; }
      main { max-width: 440px; width: 100%; border: 1px solid #2b303b; border-radius: 12px; padding: 24px; background: #171a21; }
      h1 { font-size: 20px; margin: 0 0 10px; }
      p { font-size: 14px; line-height: 1.5; margin: 0 0 16px; color: #cbd5e1; }
      .detail { font-size: 13px; padding: 10px 12px; border-radius: 8px; background: #1f2430; color: #fca5a5; word-break: break-word; }
      .btn { display: inline-block; padding: 8px 14px; border-radius: 8px; background: #3b82f6; color: #ffffff; text-decoration: none; font-size: 14px; font-weight: 500; }
    </style>
  </head>
  <body>
    <main data-oauth-status="${escapeHtml(input.status)}" data-oauth-kind="${escapeHtml(resolvedKind)}"${reasonAttr}${connectorAttr}>
      <h1>${escapeHtml(title)}</h1>
      <p>${escapeHtml(summary)}</p>${detailHtml}
      <a class="btn" href="${escapeHtml(deepLink)}">Return to Cairn</a>
    </main>
  </body>
</html>
`;
}
