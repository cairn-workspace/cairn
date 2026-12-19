import type { ImPlatform } from '@cairn/shared';

export function imPlatformLabel(platform: ImPlatform, t: (key: string) => string): string {
  switch (platform) {
    case 'wechat':
      return t('微信');
    case 'slack':
      return 'Slack';
  }
}
