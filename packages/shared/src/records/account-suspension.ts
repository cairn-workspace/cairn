import { isVendorLoginUrl } from '../external-url.js';
import type { AccountVendor } from './runner-accounts.js';

const SUSPENDED_BY_PROVIDER =
  /TOS_VIOLATION|violation of (?:the )?Terms of Service|service has been disabled in this account/i;
const HTTPS_URL = /https:\/\/[^\s"'<>()[\]{}\\]+/g;
const APPEAL_PAGES: Partial<Record<AccountVendor, string>> = {
  antigravity: 'https://antigravity.google.com/appeal',
};

export interface AccountSuspension {
  appealUrl?: string;
}

export function accountSuspensionOf(
  vendor: AccountVendor,
  text: string | null | undefined,
): AccountSuspension | null {
  if (text === null || text === undefined || !SUSPENDED_BY_PROVIDER.test(text)) return null;
  const quoted = [...text.matchAll(HTTPS_URL)]
    .map((match) => match[0].replace(/[.,;:]+$/, ''))
    .find((url) => /appeal/i.test(url) && isVendorLoginUrl(vendor, url));
  const appealUrl = quoted ?? APPEAL_PAGES[vendor];
  return appealUrl === undefined ? {} : { appealUrl };
}
