import { HttpError } from '../errors.js';
import type { FetchLike } from '../fetch-type.js';
import { FETCH_TIMEOUT_MS, USER_AGENT } from './client.js';

export interface OAuthExchangeInput {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
}

export interface OAuthTokenExchange {
  accessToken: string;
  scope: string;
  refreshToken: string | null;
  expiresInSeconds: number | null;
}

function projectTokenPayload(payload: unknown, what: string): OAuthTokenExchange {
  const token = (payload as { access_token?: unknown }).access_token;
  if (typeof token !== 'string' || token === '') {
    throw new HttpError(502, `${what} returned no access_token`);
  }
  const scope = (payload as { scope?: unknown }).scope;
  const refreshToken = (payload as { refresh_token?: unknown }).refresh_token;
  const expiresIn = (payload as { expires_in?: unknown }).expires_in;
  return {
    accessToken: token,
    scope: typeof scope === 'string' ? scope : '',
    refreshToken: typeof refreshToken === 'string' && refreshToken !== '' ? refreshToken : null,
    expiresInSeconds: typeof expiresIn === 'number' && expiresIn > 0 ? expiresIn : null,
  };
}

async function postOAuthForm(
  fetchImpl: FetchLike,
  url: string,
  params: Record<string, string>,
  what: string,
): Promise<OAuthTokenExchange> {
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': USER_AGENT,
      },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new HttpError(502, `${what} unreachable: ${why}`);
  }
  if (!res.ok) {
    throw new HttpError(502, `${what} upstream ${res.status}`);
  }
  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    throw new HttpError(502, `${what} returned non-json`);
  }
  return projectTokenPayload(payload, what);
}

export interface OAuthRefreshInput {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export async function refreshOAuthAccessToken(
  fetchImpl: FetchLike,
  input: OAuthRefreshInput,
): Promise<OAuthTokenExchange> {
  return postOAuthForm(
    fetchImpl,
    input.tokenUrl,
    {
      client_id: input.clientId,
      client_secret: input.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: input.refreshToken,
    },
    'oauth token refresh',
  );
}

export async function exchangeOAuthCode(
  fetchImpl: FetchLike,
  input: OAuthExchangeInput,
): Promise<OAuthTokenExchange> {
  return postOAuthForm(
    fetchImpl,
    input.tokenUrl,
    {
      client_id: input.clientId,
      client_secret: input.clientSecret,
      code: input.code,
      redirect_uri: input.redirectUri,
    },
    'oauth token exchange',
  );
}
