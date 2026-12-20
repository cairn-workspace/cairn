import { Excalidraw, StoreIncrement, serializeAsJSON } from '@excalidraw/excalidraw';
import '@excalidraw/excalidraw/index.css';
import type {
  ExcalidrawInitialDataState,
  ExcalidrawProps,
  UIOptions,
} from '@excalidraw/excalidraw/types';
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Locale } from '../../../i18n/locale.js';
import type { WhiteboardSession } from '../whiteboard-session.js';

declare global {
  interface Window {
    EXCALIDRAW_ASSET_PATH?: string | string[];
  }
}

window.EXCALIDRAW_ASSET_PATH = '/whiteboard-assets/';

const LANG_CODE: Record<Locale, string> = { zh: 'zh-CN', en: 'en' };

const DESKTOP_LAYOUT: UIOptions = { getFormFactor: () => 'desktop' };

function subscribeTheme(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => observer.disconnect();
}

const readTheme = () => (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');

const noEmbeds = () => false;

type Scene = Parameters<NonNullable<ExcalidrawProps['onChange']>>;
type Increment = Parameters<NonNullable<ExcalidrawProps['onIncrement']>>[0];

const changesDrawing = (increment: Increment) =>
  StoreIncrement.isDurable(increment) &&
  (!increment.delta.elements.isEmpty() ||
    'viewBackgroundColor' in increment.delta.appState.delta.inserted);

export default function WhiteboardCanvas({
  text,
  session,
  locale,
}: {
  text: string;
  session: WhiteboardSession | null;
  locale: Locale;
}) {
  const theme = useSyncExternalStore(subscribeTheme, readTheme);
  const [initialData] = useState(() => ({
    ...(JSON.parse(text) as ExcalidrawInitialDataState),
    scrollToContent: true,
  }));
  const scene = useRef<Scene | null>(null);
  useLayoutEffect(() => {
    if (session === null) return;
    session.attach(() => {
      const latest = scene.current;
      return latest === null ? null : serializeAsJSON(...latest, 'local');
    });
    return () => session.flush();
  }, [session]);
  return (
    <div data-testid="artifact-whiteboard-canvas" className="relative min-h-0 flex-1">
      <Excalidraw
        initialData={initialData}
        viewModeEnabled={session === null}
        theme={theme}
        langCode={LANG_CODE[locale]}
        validateEmbeddable={noEmbeds}
        UIOptions={DESKTOP_LAYOUT}
        onChange={(elements: Scene[0], appState: Scene[1], files: Scene[2]) => {
          scene.current = [elements, appState, files];
        }}
        onIncrement={(increment: Increment) => {
          if (session !== null && changesDrawing(increment)) session.changed();
        }}
      />
    </div>
  );
}
