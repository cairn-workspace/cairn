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
      // The menu bar and the tray speak the page's language.
      setLocale: (locale) => {
        invoke('set_app_locale', { locale }).catch(() => {});
      },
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
    // The menu bar and the tray send the page's commands (settings, new-task, search, back, forward, change-host).
    menu: {
      subscribe: (listener) => listen('cairn:menu', listener),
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
      publish: () => {},
      onOpened: () => () => {},
    },
    host: {
      status: () => invoke('host_status'),
      addRemote: ({ name, url }) => invoke('host_add_remote', { name, url }),
      removeRemote: (id) => invoke('host_remove_remote', { id }),
      switch: (id, pressedAtMs) => invoke('host_switch', { id, pressedAtMs: pressedAtMs ?? null }),
      setResident: (enabled) => invoke('host_set_resident', { enabled }),
      // The steps of opening or changing the host, with the seconds since they began (host_switch.rs); null when
      // nothing is under way.
      transition: () => invoke('host_transition'),
      onTransition: (listener) => listen('cairn:host-transition', listener),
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
      copy: () => invoke('get_boot_copy'),
      getError: () => invoke('get_boot_error'),
      retry: () => invoke('retry_boot'),
      onError: (listener) => listen('cairn:boot-error', listener),
    },
  };
})();
