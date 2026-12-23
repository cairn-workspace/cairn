import { ATTACHMENT_MAX_BYTES, TRANSCRIBE_MAX_AUDIO_BYTES } from '@cairn/shared';
import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { routePath } from 'hono/route';

const KIB = 1024;
const MIB = 1024 * KIB;
const DEFAULT_BODY_BYTES = 2 * MIB;
const MULTIPART_BODY_BYTES = ATTACHMENT_MAX_BYTES + 64 * KIB;
// OAR `attach_file` posts base64 inside JSON, so the body grows by 4/3 plus the envelope.
const OAR_ATTACHMENT_BODY_BYTES = 4 * Math.ceil(ATTACHMENT_MAX_BYTES / 3) + 64 * KIB;

function budgetOf(c: Context): number {
  switch (routePath(c, -1)) {
    case '/api/teams/:teamId/computers/:computerId/screen':
    case '/api/teams/:teamId/computers/:computerId/control':
      return 4 * KIB;
    case '/api/machine/computer-skills':
      return 16 * MIB;
    case '/api/machine/sync':
      return 8 * MIB;
    case '/api/machine/computer-skills/files':
      return 4 * MIB;
    case '/api/machine/antigravity/verify':
      return 128 * KIB;
    case '/api/machine/accounts/sync/event':
      return 512 * KIB;
    case '/api/teams/:id/account-syncs':
    case '/api/teams/:id/account-syncs/:syncId':
    case '/api/teams/:id/account-syncs/:syncId/retry':
    case '/api/teams/:id/account-syncs/:syncId/code':
    case '/api/teams/:id/account-syncs/:syncId/cancel':
    case '/api/machine/accounts/login/event':
    case '/api/teams/:id/machines/:mid/accounts/:vendor/login':
    case '/api/teams/:id/machines/:mid/accounts/logins/:loginId/code':
    case '/api/teams/:id/machines/:mid/accounts/logins/:loginId/cancel':
      return 16 * KIB;
    case '/api/machine/computer/:callId':
      return 24 * MIB;
    case '/api/machine/computer/:callId/attachment':
    case '/api/teams/:id/transcriptions':
      return TRANSCRIBE_MAX_AUDIO_BYTES + 64 * KIB;
    case '/api/teams/:id/transcriptions/session':
      return 4 * KIB;
    case '/api/uploads/upload':
      return MULTIPART_BODY_BYTES;
    case '/api/machine/oar/attachments':
      return OAR_ATTACHMENT_BODY_BYTES;
    case '/api/server/host-migration/import':
      return 256 * MIB;
    case '/api/skills':
      return c.req.method === 'POST' ? 12 * MIB : DEFAULT_BODY_BYTES;
    case '/api/teams/:id/skills/:sid':
      return c.req.method === 'PUT' ? 12 * MIB : DEFAULT_BODY_BYTES;
    default:
      return DEFAULT_BODY_BYTES;
  }
}

export const limitApiRequestBody: MiddlewareHandler = (c, next) => {
  // Raw workspace file streams pass through up to WORKSPACE_FILE_RAW_LIMIT (200 MiB)
  // without buffering the body ahead of the route handler; size is enforced inline.
  if (
    routePath(c, -1) === '/api/machine/workspace-file-raw/:requestId' &&
    !(c.req.header('content-type') ?? '').includes('application/json')
  ) {
    return next();
  }
  return bodyLimit({
    maxSize: budgetOf(c),
    onError: (c) =>
      routePath(c, -1) === '/api/uploads/upload'
        ? c.json({ error: `invalid size: must be 0..${ATTACHMENT_MAX_BYTES}` }, 400)
        : c.json({ error: 'request body too large' }, 413),
  })(c, next);
};
