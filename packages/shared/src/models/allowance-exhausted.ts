export const STANDALONE_ALLOWANCE_MAX_CHARS = 320;

export const ALLOWANCE_BILLING_ERROR_RE =
  /\b(?:credit\s+balance(?:\s+is\s+too\s+low)?|balance\s+is\s+too\s+low|out\s+of\s+credits?|no\s+credits?\s+left|credits?\s+exhausted|insufficient[\s_-]*(?:credit|credits|funds|balance)|(?:credit|credits|balance)\s+is\s+insufficient|billing|payment\s+required|402)\b|余额不足|积分不足|点数不足|欠费/i;

export const ALLOWANCE_QUOTA_ERROR_RE =
  /\b(?:third[- ]party\s+(?:usage\s+limit|quota)(?:\s+reached)?|individual\s+quota\s+reached|(?:monthly\s+|5-hour\s+(?:third[- ]party\s+)?)?usage[\s_-]*limit(?:[\s_-]+reached)?|free\s+usage\s+exceeded|(?:run|ran)\s+out\s+of\s+(?:free\s+)?usage|quota\s+(?:reached|exceeded|exhausted|limit)|insufficient[\s_-]*quota|quota\s+is\s+insufficient|you(?:'ve|’ve| have)\s+(?:hit|reached|exceeded)\s+(?:your\s+)?(?:[\p{L}\p{N}_-]+\s+){0,3}(?:usage\s+)?(?:limit|quota)|all\s+available\s+accounts\s+exhausted|accounts\s+exhausted|quota|credits)\b|(?:(?:本月|今日|今天|本周|近\s*\d+\s*天)\s*)?(?:免费)?(?:额度|(?:使用)?次数)(?:不足|已?(?:用完|耗尽|达上限|用尽))|已达到?[^。；;，,\n]{0,24}(?:用量|使用|额度|次数)上限/iu;

export const ALLOWANCE_RATE_LIMIT_ERROR_RE = /\b(?:rate[\s_-]*limit|too\s+many\s+requests\b)/i;

const STANDALONE_ALLOWANCE_LEAD_EN_RE =
  /^(?:(?:error|notice)\s*:\s*)?(?:(?:individual|third[- ]party)\s+quota\s+reached|(?:5-hour\s+)?(?:third[- ]party\s+)?(?:monthly\s+|free\s+)?usage\s+limit(?:\s+reached)?|free\s+usage\s+exceeded|you(?:'ve|’ve| have)\s+run\s+out\s+of\s+(?:free\s+)?usage|(?:gemini\s+)?(?:usage\s+limit|quota\s+(?:reached|exceeded|exhausted|limit))|rate[\s_-]*limit(?:ed)?|too\s+many\s+requests|you(?:'ve|’ve| have)\s+(?:hit|reached|exceeded)\s+(?:your\s+)?(?:[\p{L}\p{N}_-]+\s+){0,3}(?:usage\s+)?(?:limit|quota)|you(?:'re|’re| are)\s+out\s+of\s+credits?|credit\s+balance(?:\s+is\s+too\s+low)?|balance\s+is\s+too\s+low|no\s+credits?\s+left|credits?\s+exhausted|insufficient[\s_-]*(?:credit|credits|funds|balance|quota)|(?:http\s+)?402\b(?:\s+payment\s+required)?|payment\s+required)\b/iu;

const STANDALONE_ALLOWANCE_LEAD_ZH_RE =
  /^(?:(?:(?:本月|今日|今天|本周|近\s*\d+\s*天)\s*)?(?:免费)?(?:额度|(?:使用)?次数)(?:不足|已?(?:用完|耗尽|达上限|用尽))|余额不足|积分不足|点数不足|欠费|已达到?[^。；;，,\n]{0,24}(?:用量|使用|额度|次数)上限)(?:$|[。，,!！；;.\s：:])/u;

export function isAllowanceBillingErrorText(text: string): boolean {
  return text !== '' && ALLOWANCE_BILLING_ERROR_RE.test(text);
}

export function isAllowanceBillingOrQuotaErrorText(text: string): boolean {
  return (
    text !== '' && (ALLOWANCE_BILLING_ERROR_RE.test(text) || ALLOWANCE_QUOTA_ERROR_RE.test(text))
  );
}

export function isAllowanceExhaustedErrorText(text: string): boolean {
  return (
    text !== '' &&
    (ALLOWANCE_BILLING_ERROR_RE.test(text) ||
      ALLOWANCE_QUOTA_ERROR_RE.test(text) ||
      ALLOWANCE_RATE_LIMIT_ERROR_RE.test(text))
  );
}

export function isAllowanceExhaustedStatus(status: unknown): boolean {
  return status === 429 || status === 402 || status === '429' || status === '402';
}

export function isStandaloneAllowanceExhaustedText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === '' || trimmed.length > STANDALONE_ALLOWANCE_MAX_CHARS) return false;
  if (trimmed.includes('```') || /\n\s*\n/.test(trimmed)) return false;
  const cleaned = trimmed.replace(/^(?:\u26a0\ufe0f?|\u26a0|!)\s*/u, '').trimStart();
  return (
    STANDALONE_ALLOWANCE_LEAD_EN_RE.test(cleaned) || STANDALONE_ALLOWANCE_LEAD_ZH_RE.test(cleaned)
  );
}
