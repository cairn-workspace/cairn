import type { DesignVersionRecord } from '@cairn/shared';
import { useEffect, useRef, useState } from 'react';
import { EditSession } from './edit-session.js';
import type { useSaveArtifactVersion } from './use-artifact-versions.js';

interface SessionView {
  viewKey: string;
  fileKey: string;
  session: EditSession;
}

export interface EditView {
  viewKey: string;
  fileKey: string;
  session: EditSession | null;
}

let sessionCount = 0;

export function useEditSession({
  editable,
  active = true,
  liveKey,
  shown,
  saver,
}: {
  editable: boolean;
  active?: boolean;
  liveKey: string;
  shown: DesignVersionRecord | undefined;
  saver: ReturnType<typeof useSaveArtifactVersion>;
}): EditView {
  const io = useRef(saver);
  io.current = saver;
  const [, bump] = useState(0);
  const start = (key: string): SessionView => ({
    viewKey: `${key}#session-${++sessionCount}`,
    fileKey: key,
    session: new EditSession({
      post: (save) => io.current.post(save),
      landed: (version, content) => void io.current.landed(version, content),
      settled: () => bump((count) => count + 1),
    }),
  });
  const [view, setView] = useState(() => start(liveKey));
  let next = view;
  if (editable && view.fileKey !== liveKey) {
    if (view.session.owns(shown?.id)) next = { ...view, fileKey: liveKey };
    else if (!view.session.isAheadOf(shown?.seq ?? 0)) next = start(liveKey);
  }
  if (next !== view) setView(next);
  const holding = editable && next.fileKey !== liveKey;
  useEffect(() => {
    if (holding) next.session.flush();
  }, [holding, next.session]);
  const wasActive = useRef(active);
  useEffect(() => {
    const deactivated = wasActive.current && !active;
    wasActive.current = active;
    if (deactivated) next.session.flush();
  }, [active, next.session]);
  useEffect(() => {
    next.session.activate();
    return () => next.session.dispose();
  }, [next.session]);
  return editable ? next : { viewKey: `${liveKey}#view`, fileKey: liveKey, session: null };
}
