import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Toaster } from '../../src/components/ui/toaster.js';
import { TooltipProvider } from '../../src/components/ui/tooltip.js';
import { I18nProvider } from '../../src/i18n/provider.js';
import { keepSelectionThroughRowChanges } from '../../src/kept-range.js';
import { trackPointerFocus } from '../../src/pointer-focus.js';
import { safeLocalStorage } from '../../src/safe-storage.js';
import { trackSelectionHighlight } from '../../src/selection-highlight.js';
import { resolveStoredTheme } from '../../src/theme.js';
import '../../src/styles/fonts.css';
import '../../src/styles/motion.css';
import '../../src/styles/app.css';
import { Gallery, GalleryOnly } from './gallery.js';
import { readGalleryParams } from './gallery-params.js';

trackPointerFocus();
trackSelectionHighlight();
keepSelectionThroughRowChanges();
const params = readGalleryParams(window.location.search);
const theme = params.theme ?? resolveStoredTheme(safeLocalStorage());
document.documentElement.classList.toggle('light', theme === 'light');

const container = document.getElementById('root');
if (container == null) {
  throw new Error('#root missing in design.html');
}

createRoot(container).render(
  <StrictMode>
    <I18nProvider initialLocale="en">
      <TooltipProvider delay={500}>
        {params.only == null ? (
          <Gallery />
        ) : (
          <GalleryOnly id={params.only} theme={theme} width={params.width} />
        )}
      </TooltipProvider>
      <Toaster expand visibleToasts={4} />
    </I18nProvider>
  </StrictMode>,
);
