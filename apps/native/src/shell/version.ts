import { appInfo } from 'nsh';

export const NSH_VERSION = '0.10.0';

export function shellVersion(): string {
  return appInfo().version ?? '0.0.0';
}
