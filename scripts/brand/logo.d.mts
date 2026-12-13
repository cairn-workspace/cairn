export function appIconJson(platform: 'iOS' | 'macOS'): string;
export function brandFiles(): [path: string, content: string][];
export declare const APP_ICON: string;
export declare const ICNS_SLOTS: [type: string, px: number][];
export declare const WEB_ICONS: {
  path: string;
  px: number;
  rendition: 'Default' | 'Dark';
  shape: 'any' | 'bleed';
}[];
export function trayFiles(): [path: string, content: Buffer][];
