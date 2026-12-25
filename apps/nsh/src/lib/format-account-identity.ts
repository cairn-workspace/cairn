const LONG_NUMERIC_ID = /^ID\s+(\d{8,})$/;

export function formatAccountIdentity(identity: string | null | undefined): string | null {
  if (typeof identity !== 'string') return null;
  const trimmed = identity.trim();
  if (trimmed === '') return null;
  const numeric = LONG_NUMERIC_ID.exec(trimmed);
  if (numeric?.[1]) {
    const digits = numeric[1];
    return `${digits.slice(0, 4)}…${digits.slice(-4)}`;
  }
  return trimmed;
}
