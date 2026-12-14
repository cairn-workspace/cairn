import type { OarManagedHarnessRuntime } from '@cairn/shared';

export type FakeOAuthVendorKey =
  | 'chatgpt'
  | 'claude'
  | 'copilot'
  | 'xai'
  | 'antigravity'
  | 'generic';

export interface RuntimeFakeLoginEntry {
  readonly wireProtocol: 'openai' | 'anthropic' | 'gemini';
  readonly fakeOAuthVendor: FakeOAuthVendorKey | null;
  readonly loginMode: 'fake-oauth-verified' | 'api-key-only' | 'none-local-or-acp';
}

/**
 * Clause 6 audit table: every Cairn runtime mapped to its fake-verified OAuth login
 * flow (via s169 FakeOAuthServer) or non-OAuth / no-login-flow classification.
 */
export const RUNTIME_FAKE_LOGIN_MATRIX: Readonly<
  Record<OarManagedHarnessRuntime | 'acp', RuntimeFakeLoginEntry>
> = {
  claude: {
    wireProtocol: 'anthropic',
    fakeOAuthVendor: 'claude',
    loginMode: 'fake-oauth-verified',
  },
  codex: {
    wireProtocol: 'openai',
    fakeOAuthVendor: 'chatgpt',
    loginMode: 'fake-oauth-verified',
  },
  pi: {
    wireProtocol: 'openai',
    fakeOAuthVendor: 'generic',
    loginMode: 'fake-oauth-verified',
  },
  opencode: {
    wireProtocol: 'openai',
    fakeOAuthVendor: 'generic',
    loginMode: 'fake-oauth-verified',
  },
  antigravity: {
    wireProtocol: 'gemini',
    fakeOAuthVendor: 'antigravity',
    loginMode: 'fake-oauth-verified',
  },
  qoder: {
    wireProtocol: 'openai',
    fakeOAuthVendor: 'generic',
    loginMode: 'fake-oauth-verified',
  },
  bottega: {
    wireProtocol: 'openai',
    fakeOAuthVendor: null,
    loginMode: 'api-key-only',
  },
  cursor: {
    wireProtocol: 'openai',
    fakeOAuthVendor: null,
    loginMode: 'api-key-only',
  },
  kimi: {
    wireProtocol: 'openai',
    fakeOAuthVendor: null,
    loginMode: 'api-key-only',
  },
  grok: {
    wireProtocol: 'openai',
    fakeOAuthVendor: 'xai',
    loginMode: 'fake-oauth-verified',
  },
  qwen: {
    wireProtocol: 'openai',
    fakeOAuthVendor: null,
    loginMode: 'api-key-only',
  },
  codebuddy: {
    wireProtocol: 'openai',
    fakeOAuthVendor: null,
    loginMode: 'api-key-only',
  },
  factory: {
    wireProtocol: 'openai',
    fakeOAuthVendor: null,
    loginMode: 'api-key-only',
  },
  dsh: {
    wireProtocol: 'openai',
    fakeOAuthVendor: null,
    loginMode: 'none-local-or-acp',
  },
  devin: {
    wireProtocol: 'openai',
    fakeOAuthVendor: 'generic',
    loginMode: 'fake-oauth-verified',
  },
  morph: {
    wireProtocol: 'openai',
    fakeOAuthVendor: null,
    loginMode: 'api-key-only',
  },
  cybion: {
    wireProtocol: 'openai',
    fakeOAuthVendor: null,
    loginMode: 'api-key-only',
  },
  dim: {
    wireProtocol: 'openai',
    fakeOAuthVendor: null,
    loginMode: 'api-key-only',
  },
  muse: {
    wireProtocol: 'openai',
    fakeOAuthVendor: 'generic',
    loginMode: 'fake-oauth-verified',
  },
  bub: {
    wireProtocol: 'openai',
    fakeOAuthVendor: null,
    loginMode: 'api-key-only',
  },
  'minimax-code': {
    wireProtocol: 'openai',
    fakeOAuthVendor: 'generic',
    loginMode: 'fake-oauth-verified',
  },
  fx: {
    wireProtocol: 'openai',
    fakeOAuthVendor: null,
    loginMode: 'api-key-only',
  },
  vibe: {
    wireProtocol: 'openai',
    fakeOAuthVendor: null,
    loginMode: 'api-key-only',
  },
  oi: {
    wireProtocol: 'openai',
    fakeOAuthVendor: null,
    loginMode: 'api-key-only',
  },
  acp: {
    wireProtocol: 'openai',
    fakeOAuthVendor: null,
    loginMode: 'none-local-or-acp',
  },
};
