import { createContext, useContext } from 'react';
import { useKeyCommand } from '../../keymap/keymap.js';

export const ArtifactPanelControlContext = createContext<{ active: boolean }>({ active: true });

export function useArtifactPanelControl() {
  return useContext(ArtifactPanelControlContext);
}

export const fromToast = (event: KeyboardEvent | null): boolean =>
  event?.target instanceof HTMLElement &&
  event.target.closest('[role="status"][data-kind]') !== null;

export function useArtifactEscape(enabled: boolean, onEscape: () => void): void {
  useKeyCommand(
    'artifact.closeHistory',
    (event) => {
      if (fromToast(event)) return false;
      onEscape();
      return undefined;
    },
    enabled,
  );
}
