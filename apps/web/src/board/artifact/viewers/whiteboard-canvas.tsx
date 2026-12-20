import { Excalidraw, MainMenu, restore, serializeAsJSON } from '@excalidraw/excalidraw';
import '@excalidraw/excalidraw/index.css';
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { Locale } from '../../../i18n/locale.js';

declare global {
  interface Window {
    EXCALIDRAW_ASSET_PATH?: string | string[];
  }
}

window.EXCALIDRAW_ASSET_PATH = '/whiteboard-assets/';

const LANG_CODE: Record<Locale, string> = { zh: 'zh-CN', en: 'en' };

function subscribeTheme(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => observer.disconnect();
}

const readTheme = () => (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');

const noEmbeds = () => false;

function fitOnceLoaded(api: ExcalidrawImperativeAPI): void {
  const stop = api.onChange((elements) => {
    if (elements.length === 0) return;
    stop();
    api.scrollToContent(elements, { fitToContent: true });
  });
}

export type SceneReader = () => string;

export default function WhiteboardCanvas({
  text,
  editing,
  locale,
  onReader,
}: {
  text: string;
  editing: boolean;
  locale: Locale;
  onReader: (read: SceneReader | null) => void;
}) {
  const theme = useSyncExternalStore(subscribeTheme, readTheme);
  useEffect(() => () => onReader(null), [onReader]);
  const initialData = useMemo(() => {
    const scene = restore(JSON.parse(text), null, null);
    return {
      elements: scene.elements,
      appState: { ...scene.appState, viewBackgroundColor: 'transparent' },
      files: scene.files,
    };
  }, [text]);
  return (
    <div data-testid="artifact-whiteboard-canvas" className="relative min-h-0 flex-1">
      <Excalidraw
        initialData={initialData}
        viewModeEnabled={!editing}
        theme={theme}
        langCode={LANG_CODE[locale]}
        validateEmbeddable={noEmbeds}
        UIOptions={{
          canvasActions: {
            loadScene: false,
            saveToActiveFile: false,
            export: false,
            saveAsImage: false,
            toggleTheme: false,
            changeViewBackgroundColor: false,
          },
        }}
        excalidrawAPI={(api: ExcalidrawImperativeAPI) => {
          if (initialData.elements.length > 0) fitOnceLoaded(api);
          onReader(() =>
            serializeAsJSON(api.getSceneElements(), api.getAppState(), api.getFiles(), 'local'),
          );
        }}
      >
        <MainMenu>
          <MainMenu.DefaultItems.SearchMenu />
          <MainMenu.DefaultItems.Help />
          <MainMenu.DefaultItems.ClearCanvas />
        </MainMenu>
      </Excalidraw>
    </div>
  );
}
