import { attachmentExtOf } from '@cairn/shared';
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { useLocation, useNavigate } from 'react-router';
import {
  ARTIFACT_NAME_PARAM,
  ARTIFACT_PARAM,
  type FileTarget,
  type OpenFileOptions,
} from '../file-pane.js';
import { conversationPanelKey, sidePanelStore, tabsWithFile } from '../side-panel-store.js';
import { PANE_PARAM } from '../work-panel.js';
import { rememberFileLayerOpener } from './file-layer-opener.js';

export const ARTIFACT_FROM_PARAM = 'artifactFrom';

let openCount = 0;

function openedOf(state: unknown): number {
  if (typeof state !== 'object' || state === null || !('artifactOpened' in state)) return 0;
  return typeof state.artifactOpened === 'number' ? state.artifactOpened : 0;
}

export function artifactKey(attachmentId: string, fileName: string): string {
  const ext = attachmentExtOf(fileName);
  return ext === '' ? attachmentId : `${attachmentId}.${ext}`;
}

export function artifactTargetOf(params: URLSearchParams): FileTarget | null {
  const key = params.get(ARTIFACT_PARAM);
  if (key === null || key === '') return null;
  return { key, name: params.get(ARTIFACT_NAME_PARAM) ?? key.slice(key.lastIndexOf('/') + 1) };
}

export function artifactFromOf(params: URLSearchParams): string | null {
  const from = params.get(ARTIFACT_FROM_PARAM);
  return from === null || from === '' ? null : from;
}

export function withArtifact(
  prev: URLSearchParams,
  target: FileTarget | null,
  fromThreadId?: string | null,
): URLSearchParams {
  const params = new URLSearchParams(prev);
  if (target === null) {
    params.delete(ARTIFACT_PARAM);
    params.delete(ARTIFACT_NAME_PARAM);
    params.delete(ARTIFACT_FROM_PARAM);
    return params;
  }
  params.set(ARTIFACT_PARAM, target.key);
  params.set(ARTIFACT_NAME_PARAM, target.name);
  if (fromThreadId === null) params.delete(ARTIFACT_FROM_PARAM);
  else if (fromThreadId !== undefined) params.set(ARTIFACT_FROM_PARAM, fromThreadId);
  return params;
}

export interface ArtifactPanelState {
  target: FileTarget | null;
  fromThread: string | null;
  opened: number;
  tabs: readonly FileTarget[];
  open: (
    target: FileTarget,
    replaces?: string | null,
    fromThreadId?: string | null,
    options?: OpenFileOptions,
  ) => void;
  select: (target: FileTarget) => void;
  closeTab: (key: string) => void;
  closePanel: () => void;
}

export function useArtifactPanel(projectId?: string | null): ArtifactPanelState {
  const location = useLocation();
  const navigate = useNavigate();
  const params = useMemo(() => new URLSearchParams(location.search), [location.search]);
  const resolvedProjectId = projectId !== undefined ? projectId : params.get('project');
  const convKey = conversationPanelKey(resolvedProjectId);
  const convState = useSyncExternalStore(
    sidePanelStore.subscribe,
    () => sidePanelStore.stateOf(convKey),
    () => sidePanelStore.stateOf(convKey),
  );
  const target = artifactTargetOf(params);
  const fromThread = artifactFromOf(params);
  const tabs = useMemo(
    () => (target === null ? convState.files : tabsWithFile(convState.files, target, null)),
    [convState.files, target],
  );
  const go = useCallback(
    (
      next: FileTarget | null,
      replace: boolean,
      state?: { artifactOpened: number },
      fromThreadId?: string | null,
      fallbackPane?: string | null,
    ) => {
      const nextParams = withArtifact(new URLSearchParams(location.search), next, fromThreadId);
      if (next === null && fallbackPane != null) {
        nextParams.set(PANE_PARAM, fallbackPane);
      }
      const search = nextParams.toString();
      // The panel store changes at once, so its URL commits with it: a Back that lands before a deferred URL render
      // would otherwise return to the old URL with the store still open.
      navigate(
        { pathname: location.pathname, search: search === '' ? '' : `?${search}` },
        { replace, state, flushSync: true },
      );
    },
    [navigate, location.pathname, location.search],
  );
  const open = useCallback(
    (
      next: FileTarget,
      replaces: string | null = null,
      fromThreadId: string | null = null,
      options?: OpenFileOptions,
    ) => {
      if (target === null) rememberFileLayerOpener();
      sidePanelStore.openFile(convKey, next, replaces, options);
      openCount += 1;
      go(next, target !== null, { artifactOpened: openCount }, fromThreadId);
    },
    [convKey, go, target],
  );
  const select = useCallback(
    (next: FileTarget) => {
      sidePanelStore.selectFile(convKey, next);
      go(next, true);
    },
    [convKey, go],
  );
  const closePanel = useCallback(() => {
    sidePanelStore.collapse();
    go(null, true);
  }, [go]);
  const closeTab = useCallback(
    (key: string) => {
      const nextState = sidePanelStore.closeFile(convKey, key);
      if (target?.key !== key) return;
      if (nextState.selected === 'artifact' && nextState.file !== null) {
        const nextFile = nextState.files.find((item) => item.key === nextState.file) ?? null;
        go(nextFile, true);
        return;
      }
      if (nextState.selected !== null && nextState.selected !== 'artifact') {
        go(null, true, undefined, undefined, nextState.selected);
        return;
      }
      go(null, true);
    },
    [convKey, go, target],
  );
  return {
    target,
    fromThread,
    opened: openedOf(location.state),
    tabs,
    open,
    select,
    closeTab,
    closePanel,
  };
}
