(() => {
  if (window.cairnDesktop) return;

  const tauri = () => window.__TAURI__;
  const invoke = async (cmd, args = {}) => {
    try {
      return await tauri()?.core?.invoke(cmd, args);
    } catch (err) {
      console.error('[cairn-tauri] invoke failed:', cmd, err);
      throw err;
    }
  };
  const listen = (event, cb) => {
    const ev = tauri()?.event;
    if (!ev) return () => {};
    let unlisten = () => {};
    ev.listen(event, (e) => cb(e.payload)).then((fn) => {
      unlisten = fn;
    });
    return () => unlisten();
  };

  let presenceSeq = 0;
  const toPresenceState = (raw) => ({
    clientId: 'tauri-mac',
    mainWindowOpen: true,
    windowFocused: typeof document === 'undefined' ? true : !document.hidden,
    screenLocked: Boolean(raw?.locked || raw?.sleeping),
    systemIdleSec: 0,
  });

  const asText = (value) => (typeof value === 'string' ? value : '');
  const asBool = (value) => value === true;
  const withId = (item) => {
    if (typeof item !== 'object' || item === null) return null;
    return typeof item.id === 'string' && item.id !== '' ? item : null;
  };
  const checkItem = (item) => ({
    id: item.id,
    label: asText(item.title),
    kind: 'check',
    enabled: item.enabled !== false,
    checked: asBool(item.on),
  });

  const trayMenuItemSpecs = (item) => {
    const source = withId(item);
    if (source === null) return [];
    const title = asText(source.title);
    switch (source.kind) {
      case 'header':
        return [{ id: source.id, label: title, kind: 'item', enabled: false }];
      case 'row': {
        const status = asText(source.status);
        const open =
          typeof source.open === 'object' && source.open !== null ? source.open : undefined;
        return [
          {
            id: source.id,
            label: status === '' ? title : `${title} · ${status}`,
            kind: 'item',
            enabled: open !== undefined,
            ...(open?.kind === 'path' && typeof open.path === 'string' ? { route: open.path } : {}),
          },
        ];
      }
      case 'switch':
      case 'choice':
        return [checkItem(source)];
      case 'disclosure': {
        const children = Array.isArray(source.children) ? source.children : [];
        return [
          { id: source.id, label: title, kind: 'item', enabled: false },
          ...children.flatMap((child) => {
            const choice = withId(child);
            return choice?.kind === 'choice' ? [checkItem(choice)] : [];
          }),
        ];
      }
      case 'command':
        return [{ id: source.id, label: title, kind: 'item', enabled: true }];
      case 'separator':
        return [{ id: source.id, kind: 'separator' }];
      default:
        return [];
    }
  };

  const nativeTrayMenuToTauriItems = (menu) => {
    if (typeof menu !== 'object' || menu === null || !Array.isArray(menu.items)) return null;
    const items = menu.items.flatMap(trayMenuItemSpecs);
    return menu.items.length > 0 && items.length === 0 ? null : items;
  };

  window.cairnDesktop = {
    shell: {
      platform: 'darwin',
      arch: 'arm64',
      kind: 'tauri',
      shellVersion: '0.1.0',
      bridgeVersion: 1,
      capabilities: {
        updateInstall: true,
        remoteServerUpdate: false,
        antigravitySignIn: false,
        hostSwitch: true,
        localProviders: false,
        devinSignIn: false,
        localRunner: false,
        ownComputer: false,
      },
      isFullScreen: async () =>
        (await tauri()?.window?.getCurrentWindow()?.isFullscreen()) ?? false,
      setLocale: () => {},
      onFullScreenChange: () => () => {},
    },
    windowControls: {
      setVisible: (visible) => {
        invoke('set_window_controls_visible', { visible: visible === true });
      },
    },
    navigate: {
      subscribe: (listener) => listen('cairn:navigate', listener),
    },
    notify: {
      show: (payload) => {
        invoke('send_notification', {
          title: String(payload?.title ?? 'Cairn'),
          body: String(payload?.body ?? ''),
        });
      },
      dismiss: () => {},
      onFailed: () => () => {},
    },
    presence: {
      state: async () => toPresenceState(await invoke('get_presence_state')),
      nextSeq: () => {
        presenceSeq += 1;
        return presenceSeq;
      },
      subscribe: (listener) =>
        listen('cairn:presence', (payload) => listener(toPresenceState(payload))),
    },
    tray: {
      state: async () => null,
      subscribe: () => () => {},
      open: () => {},
      setRunner: async () => {},
      setKeepAwake: (mode) => invoke('toggle_keep_awake', { enabled: mode !== 'system' }),
      resize: () => {},
      hide: () => {},
      quit: () => invoke('quit_app'),
      publish: (menu) => {
        const items = nativeTrayMenuToTauriItems(menu);
        if (items === null) {
          console.error('[cairn-tauri] invalid tray menu; not replacing the current menu');
          return undefined;
        }
        return invoke('set_tray_menu', { items });
      },
      onOpened: () => () => {},
    },
    host: {
      status: () => invoke('host_status'),
      addRemote: ({ name, url }) => invoke('host_add_remote', { name, url }),
      removeRemote: (id) => invoke('host_remove_remote', { id }),
      switch: (id) => invoke('host_switch', { id }),
      setResident: (enabled) => invoke('host_set_resident', { enabled }),
      relaunch: () => invoke('relaunch_app'),
      backToActive: () => invoke('navigate_active_host'),
    },
    update: {
      state: () => invoke('get_update_state'),
      check: () => invoke('check_for_updates'),
      install: () => invoke('install_update'),
      rollbackNotice: async () => null,
      subscribe: () => () => {},
      remoteState: async () => null,
      retryRemote: async () => {},
      subscribeRemote: () => () => {},
    },
    boot: {
      getError: () => invoke('get_boot_error'),
      retry: () => invoke('retry_boot'),
      onError: (listener) => listen('cairn:boot-error', listener),
    },
  };
})();
