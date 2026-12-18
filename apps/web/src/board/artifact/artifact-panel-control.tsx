import { createContext, useContext } from 'react';

export const ArtifactPanelControlContext = createContext<{ active: boolean }>({ active: true });

export function useArtifactPanelControl() {
  return useContext(ArtifactPanelControlContext);
}
