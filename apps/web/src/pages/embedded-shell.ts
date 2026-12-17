import { createContext, useContext } from 'react';

export interface SettingsBreadcrumbTail {
  label: string;
  onBack?: () => void;
}

export interface EmbeddedShellValue {
  titleMetaSlot: HTMLElement | null;
  setBreadcrumbTail?: (tail: SettingsBreadcrumbTail | null) => void;
  active?: boolean;
}

export const EmbeddedShell = createContext<EmbeddedShellValue | null>(null);

export function useEmbeddedShellActive(): boolean {
  return useContext(EmbeddedShell)?.active ?? true;
}
