import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { URL, URLSearchParams } from 'node:url';

export type OAuthVendorId = 'chatgpt' | 'claude' | 'copilot' | 'xai' | 'antigravity' | 'generic';

export interface OAuthVendorProfile {
  vendor: OAuthVendorId;
  displayName: string;
  defaultScope: string;
  emailDomain: string;
}

export interface VendorOAuthUrls {
  vendor: OAuthVendorId;
  deviceAuthorizationUrl: string;
  authorizeUrl: string;
  tokenUrl: string;
  userInfoUrl: string;
  approveUrl: string;
}

export interface RecordedOAuthRequest {
  method: string;
  path: string;
  vendor: string;
  body: Record<string, string>;
  receivedAt: number;
}

export interface FakeOAuthServer {
  url: string;
  port: number;
  requests: RecordedOAuthRequest[];
  vendorUrls(vendor: OAuthVendorId): VendorOAuthUrls;
  approveDeviceCode(userCode: string): boolean;
  close(): Promise<void>;
}

const VENDOR_PROFILES: Record<OAuthVendorId, OAuthVendorProfile> = {
  chatgpt: {
    vendor: 'chatgpt',
    displayName: 'OpenAI ChatGPT (Fake)',
    defaultScope: 'openid profile email offline_access',
    emailDomain: 'chatgpt.fake.local',
  },
  claude: {
    vendor: 'claude',
    displayName: 'Anthropic Claude (Fake)',
    defaultScope: 'org:create_api_key user:profile user:inference',
    emailDomain: 'claude.fake.local',
  },
  copilot: {
    vendor: 'copilot',
    displayName: 'GitHub Copilot (Fake)',
    defaultScope: 'read:user copilot',
    emailDomain: 'copilot.fake.local',
  },
  xai: {
    vendor: 'xai',
    displayName: 'xAI (Fake)',
    defaultScope: 'openid profile inference',
    emailDomain: 'xai.fake.local',
  },
  antigravity: {
    vendor: 'antigravity',
    displayName: 'Google Antigravity (Fake)',
    defaultScope: 'openid email profile cloud-platform',
    emailDomain: 'antigravity.fake.local',
  },
  generic: {
    vendor: 'generic',
    displayName: 'Generic OAuth (Fake)',
    defaultScope: 'openid profile email',
    emailDomain: 'generic.fake.local',
  },
};

interface DeviceGrant {
  vendor: OAuthVendorId;
  deviceCode: string;
  userCode: string;
  scope: string;
  approved: boolean;
  consumed: boolean;
}

interface AuthCodeGrant {
  vendor: OAuthVendorId;
  code: string;
  redirectUri: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  scope: string;
  consumed: boolean;
}

interface IssuedToken {
  vendor: OAuthVendorId;
  accessToken: string;
  refreshToken: string;
  scope: string;
  subject: string;
  email: string;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    if (typeof chunk === 'string') chunks.push(Buffer.from(chunk, 'utf8'));
    else if (Buffer.isBuffer(chunk)) chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseParams(raw: string, contentType: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw.trim().length === 0) return out;
  if (contentType.includes('application/json')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string') out[k] = v;
        }
      }
      return out;
    } catch {
      return out;
    }
  }
  const params = new URLSearchParams(raw);
  for (const [k, v] of params.entries()) out[k] = v;
  return out;
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function resolveVendor(raw: string): OAuthVendorId | null {
  if (
    raw === 'chatgpt' ||
    raw === 'claude' ||
    raw === 'copilot' ||
    raw === 'xai' ||
    raw === 'antigravity' ||
    raw === 'generic'
  ) {
    return raw;
  }
  return null;
}

function sha256Base64Url(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('base64url');
}

export async function startFakeOAuthServer(): Promise<FakeOAuthServer> {
  const requests: RecordedOAuthRequest[] = [];
  const deviceByDeviceCode = new Map<string, DeviceGrant>();
  const deviceByUserCode = new Map<string, DeviceGrant>();
  const authCodes = new Map<string, AuthCodeGrant>();
  const tokens = new Map<string, IssuedToken>();

  let baseUrl = '';

  const issueToken = (vendor: OAuthVendorId, scope: string): IssuedToken => {
    const profile = VENDOR_PROFILES[vendor];
    const token: IssuedToken = {
      vendor,
      accessToken: `fake_${vendor}_at_${randomBytes(12).toString('hex')}`,
      refreshToken: `fake_${vendor}_rt_${randomBytes(12).toString('hex')}`,
      scope,
      subject: `fake-${vendor}-user`,
      email: `test@${profile.emailDomain}`,
    };
    tokens.set(token.accessToken, token);
    return token;
  };

  const server: Server = createServer(async (req, res) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    const method = (req.method ?? 'GET').toUpperCase();
    const contentType = String(req.headers['content-type'] ?? '');
    const rawBody = method === 'GET' || method === 'HEAD' ? '' : await readBody(req);
    const body = parseParams(rawBody, contentType);

    const routeMatch = /^\/([^/]+)\/oauth\/(.+)$/.exec(pathname);
    if (!routeMatch) {
      writeJson(res, 404, { error: 'not_found', error_description: `Unknown route ${pathname}` });
      return;
    }

    const vendor = resolveVendor(routeMatch[1] ?? '');
    const action = routeMatch[2] ?? '';
    if (!vendor) {
      writeJson(res, 404, { error: 'unknown_vendor', error_description: `Unknown vendor` });
      return;
    }

    requests.push({ method, path: pathname, vendor, body, receivedAt: Date.now() });
    const profile = VENDOR_PROFILES[vendor];

    if (method === 'POST' && action === 'device/code') {
      const deviceCode = `dev_${vendor}_${randomBytes(12).toString('hex')}`;
      const rawCode = randomBytes(4).toString('hex').toUpperCase();
      const userCode = `${rawCode.slice(0, 4)}-${rawCode.slice(4, 8)}`;
      const scope = body.scope ?? profile.defaultScope;
      const grant: DeviceGrant = {
        vendor,
        deviceCode,
        userCode,
        scope,
        approved: false,
        consumed: false,
      };
      deviceByDeviceCode.set(deviceCode, grant);
      deviceByUserCode.set(userCode, grant);
      writeJson(res, 200, {
        device_code: deviceCode,
        user_code: userCode,
        verification_uri: `${baseUrl}/${vendor}/oauth/approve`,
        verification_uri_complete: `${baseUrl}/${vendor}/oauth/approve?user_code=${encodeURIComponent(userCode)}`,
        expires_in: 900,
        interval: 1,
      });
      return;
    }

    if (method === 'POST' && action === 'approve') {
      const userCode = body.user_code ?? parsedUrl.searchParams.get('user_code') ?? '';
      const grant = deviceByUserCode.get(userCode);
      if (!grant || grant.vendor !== vendor) {
        writeJson(res, 400, { error: 'invalid_user_code' });
        return;
      }
      grant.approved = true;
      writeJson(res, 200, { approved: true, user_code: userCode, vendor });
      return;
    }

    if (method === 'GET' && action === 'authorize') {
      const redirectUri = parsedUrl.searchParams.get('redirect_uri') ?? '';
      const state = parsedUrl.searchParams.get('state') ?? '';
      const codeChallenge = parsedUrl.searchParams.get('code_challenge') ?? undefined;
      const codeChallengeMethod = parsedUrl.searchParams.get('code_challenge_method') ?? undefined;
      const scope = parsedUrl.searchParams.get('scope') ?? profile.defaultScope;
      if (!redirectUri) {
        writeJson(res, 400, {
          error: 'invalid_request',
          error_description: 'redirect_uri required',
        });
        return;
      }
      const code = `code_${vendor}_${randomBytes(10).toString('hex')}`;
      authCodes.set(code, {
        vendor,
        code,
        redirectUri,
        codeChallenge,
        codeChallengeMethod,
        scope,
        consumed: false,
      });
      const dest = new URL(redirectUri);
      dest.searchParams.set('code', code);
      if (state) dest.searchParams.set('state', state);
      res.writeHead(302, { location: dest.toString() });
      res.end();
      return;
    }

    if (method === 'POST' && action === 'token') {
      const grantType = body.grant_type ?? '';
      if (grantType === 'urn:ietf:params:oauth:grant-type:device_code') {
        const grant = deviceByDeviceCode.get(body.device_code ?? '');
        if (!grant || grant.vendor !== vendor) {
          writeJson(res, 400, { error: 'expired_token' });
          return;
        }
        if (!grant.approved) {
          writeJson(res, 400, { error: 'authorization_pending' });
          return;
        }
        if (grant.consumed) {
          writeJson(res, 400, { error: 'invalid_grant' });
          return;
        }
        grant.consumed = true;
        const issued = issueToken(vendor, grant.scope);
        writeJson(res, 200, {
          access_token: issued.accessToken,
          refresh_token: issued.refreshToken,
          token_type: 'Bearer',
          expires_in: 3600,
          scope: issued.scope,
        });
        return;
      }

      if (grantType === 'authorization_code') {
        const grant = authCodes.get(body.code ?? '');
        if (!grant || grant.vendor !== vendor || grant.consumed) {
          writeJson(res, 400, { error: 'invalid_grant' });
          return;
        }
        if (body.redirect_uri && body.redirect_uri !== grant.redirectUri) {
          writeJson(res, 400, {
            error: 'invalid_grant',
            error_description: 'redirect_uri mismatch',
          });
          return;
        }
        if (grant.codeChallenge) {
          const verifier = body.code_verifier ?? '';
          const computed =
            grant.codeChallengeMethod === 'plain' ? verifier : sha256Base64Url(verifier);
          if (!verifier || computed !== grant.codeChallenge) {
            writeJson(res, 400, {
              error: 'invalid_grant',
              error_description: 'PKCE code_verifier verification failed',
            });
            return;
          }
        }
        grant.consumed = true;
        const issued = issueToken(vendor, grant.scope);
        writeJson(res, 200, {
          access_token: issued.accessToken,
          refresh_token: issued.refreshToken,
          token_type: 'Bearer',
          expires_in: 3600,
          scope: issued.scope,
        });
        return;
      }

      writeJson(res, 400, { error: 'unsupported_grant_type' });
      return;
    }

    if (method === 'GET' && action === 'userinfo') {
      const auth = String(req.headers.authorization ?? '');
      const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      const issued = tokens.get(bearer);
      if (!issued || issued.vendor !== vendor) {
        writeJson(res, 401, { error: 'invalid_token' });
        return;
      }
      writeJson(res, 200, {
        sub: issued.subject,
        email: issued.email,
        name: profile.displayName,
        vendor,
      });
      return;
    }

    writeJson(res, 404, { error: 'not_found' });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;

  return {
    url: baseUrl,
    port,
    requests,
    vendorUrls(vendor: OAuthVendorId): VendorOAuthUrls {
      return {
        vendor,
        deviceAuthorizationUrl: `${baseUrl}/${vendor}/oauth/device/code`,
        authorizeUrl: `${baseUrl}/${vendor}/oauth/authorize`,
        tokenUrl: `${baseUrl}/${vendor}/oauth/token`,
        userInfoUrl: `${baseUrl}/${vendor}/oauth/userinfo`,
        approveUrl: `${baseUrl}/${vendor}/oauth/approve`,
      };
    },
    approveDeviceCode(userCode: string): boolean {
      const grant = deviceByUserCode.get(userCode);
      if (!grant) return false;
      grant.approved = true;
      return true;
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
