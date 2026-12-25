const LONG_NUMERIC_ID = /^ID\s+\d{8,}$/;

export function formatAccountIdentity(identity: string | null | undefined): string | null {
  if (typeof identity !== 'string') return null;
  const trimmed = identity.trim();
  if (trimmed === '' || LONG_NUMERIC_ID.test(trimmed)) return null;
  return trimmed;
}
