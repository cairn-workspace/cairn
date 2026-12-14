(() => {
  const root = document.getElementById('root');
  const boot = document.getElementById('boot');
  if (!root && boot) return;
  const reveal = () => {
    if (root && !root.firstElementChild) return;
    observer.disconnect();
    boot?.remove();
    void window.__TAURI__?.core.invoke('finish_startup');
  };
  const observer = new MutationObserver(reveal);
  if (root) observer.observe(root, { childList: true });
  reveal();
})();
