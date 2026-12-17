const INTERIM_CHIEF_SEGMENT_RE = /^chief-msg-.+-(?:seg-\d+|steer-.+)$/;

export function isChiefStepReplyId(id: string | undefined, stepId: string): boolean {
  if (id === undefined) return false;
  const prefix = `chief-msg-${stepId}`;
  return id === prefix || id.startsWith(`${prefix}-seg-`) || id.startsWith(`${prefix}-steer-`);
}

export function isInterimChiefSegmentId(id: string | undefined): boolean {
  return id !== undefined && INTERIM_CHIEF_SEGMENT_RE.test(id);
}
