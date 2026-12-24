const CHIEF_REPLY_ID_PREFIX = 'chief-msg-';
const INTERIM_CHIEF_SEGMENT_RE = /^chief-msg-.+-(?:seg-\d+|steer-.+)$/;

export function isChiefStepReplyId(id: string | undefined, stepId: string): boolean {
  if (id === undefined) return false;
  const prefix = `${CHIEF_REPLY_ID_PREFIX}${stepId}`;
  return id === prefix || id.startsWith(`${prefix}-seg-`) || id.startsWith(`${prefix}-steer-`);
}

export function isChiefReplyId(id: string | undefined): boolean {
  return id?.startsWith(CHIEF_REPLY_ID_PREFIX) === true;
}

export function isInterimChiefSegmentId(id: string | undefined): boolean {
  return id !== undefined && INTERIM_CHIEF_SEGMENT_RE.test(id);
}
