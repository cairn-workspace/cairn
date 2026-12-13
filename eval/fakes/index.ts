export {
  type FakeImMessage,
  type FakeImServer,
  type FakeImServerOptions,
  startFakeImServer,
} from './fake-im-server.js';
export {
  type FakeModelRule,
  type FakeModelServer,
  type FakeModelServerOptions,
  type FakeModelUsage,
  type FakeToolCall,
  type ModelProviderFormat,
  type RecordedModelRequest,
  startFakeModelServer,
} from './fake-model-server.js';
export {
  type FakeOAuthServer,
  type OAuthVendorId,
  type OAuthVendorProfile,
  type RecordedOAuthRequest,
  startFakeOAuthServer,
  type VendorOAuthUrls,
} from './fake-oauth-server.js';

import {
  type FakeImServer,
  type FakeImServerOptions,
  startFakeImServer,
} from './fake-im-server.js';
import {
  type FakeModelServer,
  type FakeModelServerOptions,
  startFakeModelServer,
} from './fake-model-server.js';
import { type FakeOAuthServer, startFakeOAuthServer } from './fake-oauth-server.js';

export interface FakeServiceSuite {
  model: FakeModelServer;
  oauth: FakeOAuthServer;
  im: FakeImServer;
  close(): Promise<void>;
}

export interface FakeServiceSuiteOptions {
  model?: FakeModelServerOptions;
  im?: FakeImServerOptions;
}

export async function startFakeServiceSuite(
  options: FakeServiceSuiteOptions = {},
): Promise<FakeServiceSuite> {
  const [model, oauth, im] = await Promise.all([
    startFakeModelServer(options.model),
    startFakeOAuthServer(),
    startFakeImServer(options.im),
  ]);
  return {
    model,
    oauth,
    im,
    async close() {
      await Promise.all([model.close(), oauth.close(), im.close()]);
    },
  };
}
