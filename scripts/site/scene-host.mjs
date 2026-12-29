// The website owns the scene's appearance. Standalone captures use the browser's theme.
export function applyTheme(player, theme) {
  if (theme !== 'dark' && theme !== 'light') return;
  player.options.dark = theme === 'dark';
  player.setDark(player.options.dark);
}

export function createHost(player) {
  const page = window.frameElement?.ownerDocument.documentElement;
  if (page) {
    const sync = () => applyTheme(player, page.dataset.theme);
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(page, { attributes: true, attributeFilter: ['data-theme'] });
    window.addEventListener('pagehide', (event) => {
      if (!event.persisted) observer.disconnect();
    });
  }
  return {
    call(name) {
      throw new Error(`No host operation in the product demo: ${name}`);
    },
  };
}
