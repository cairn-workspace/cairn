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
    let disposed = false;
    let unlisten = null;
    const callUnlisten = (fn) => {
      if (typeof fn !== 'function') return;
      try {
        Promise.resolve(fn()).catch(() => {});
      } catch {
        void 0;
      }
    };
    Promise.resolve(
      ev.listen(event, (e) => {
        if (disposed) return;
        cb(e.payload);
      }),
    ).then(
      (fn) => {
        if (disposed) {
          callUnlisten(fn);
          return;
        }
        unlisten = fn;
      },
      () => {},
    );
    return () => {
      if (disposed) return;
      disposed = true;
      const fn = unlisten;
      unlisten = null;
      callUnlisten(fn);
    };
  };

  const DEVICE_TOKEN_PREFIX = 'cairn_dev_';
  const DEVICE_TOKEN_MINT_PATH = '/api/auth/device-token';
  const REMOTE_DESCRIPTOR_PATH = '/api/remote/descriptor';
  const NO_AUTO_RETRY_PATHS = new Set([
    '/api/auth/access',
    '/api/auth/password',
    '/api/auth/signout',
    DEVICE_TOKEN_MINT_PATH,
    REMOTE_DESCRIPTOR_PATH,
  ]);
  let cachedOrigin = null;
  let cachedTokenLoaded = false;
  let cachedDeviceToken = null;
  let cachedEnvOrigin = null;
  let cachedEnvLoaded = false;
  let cachedEnvironmentId = null;
  let inFlightDescriptor = null;
  let inFlightExchange = null;
  let inFlightMint = null;
  let autoMintAttemptedOrigin = null;

  const currentHttpOrigin = () => {
    const protocol = window.location?.protocol;
    if (protocol !== 'http:' && protocol !== 'https:') return null;
    const origin = window.location?.origin;
    return typeof origin === 'string' && origin !== '' && origin !== 'null' ? origin : null;
  };

  const rawFetchRef = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;

  const loadOriginEnvironmentId = async (origin) => {
    if (!origin || rawFetchRef === null) return null;
    if (cachedEnvOrigin === origin && cachedEnvLoaded) return cachedEnvironmentId;
    if (inFlightDescriptor !== null) return inFlightDescriptor;
    inFlightDescriptor = (async () => {
      try {
        const res = await rawFetchRef(REMOTE_DESCRIPTOR_PATH, {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
        });
        if (!res.ok) return null;
        const body = await res.json().catch(() => null);
        const envId =
          typeof body?.environmentId === 'string' && body.environmentId.trim() !== ''
            ? body.environmentId.trim()
            : null;
        cachedEnvOrigin = origin;
        cachedEnvLoaded = true;
        cachedEnvironmentId = envId;
        return envId;
      } catch {
        return null;
      } finally {
        inFlightDescriptor = null;
      }
    })();
    return inFlightDescriptor;
  };

  const loadOriginDeviceToken = async (origin) => {
    if (!origin) return null;
    if (cachedOrigin === origin && cachedTokenLoaded) return cachedDeviceToken;
    try {
      const environmentId = await loadOriginEnvironmentId(origin);
      const token = await invoke('host_get_device_token', { origin, environmentId });
      cachedOrigin = origin;
      cachedTokenLoaded = true;
      cachedDeviceToken =
        typeof token === 'string' && token.startsWith(DEVICE_TOKEN_PREFIX) ? token : null;
      return cachedDeviceToken;
    } catch {
      return null;
    }
  };

  const saveOriginDeviceToken = async (origin, token, environmentId = null) => {
    if (!origin || typeof token !== 'string' || !token.startsWith(DEVICE_TOKEN_PREFIX)) return;
    const resolvedEnvId =
      typeof environmentId === 'string' && environmentId.trim() !== ''
        ? environmentId.trim()
        : await loadOriginEnvironmentId(origin);
    if (cachedOrigin === origin || origin === currentHttpOrigin()) {
      cachedOrigin = origin;
      cachedTokenLoaded = true;
      cachedDeviceToken = token;
      if (resolvedEnvId !== null) {
        cachedEnvOrigin = origin;
        cachedEnvLoaded = true;
        cachedEnvironmentId = resolvedEnvId;
      }
    }
    try {
      await invoke('host_save_device_token', { origin, token, environmentId: resolvedEnvId });
    } catch {
      // ignore persistence error when store is unavailable
    }
  };

  const clearOriginDeviceToken = async (origin) => {
    if (!origin) return;
    if (cachedOrigin === origin) {
      cachedTokenLoaded = true;
      cachedDeviceToken = null;
    }
    try {
      const environmentId = await loadOriginEnvironmentId(origin);
      await invoke('host_clear_device_token', { origin, environmentId });
    } catch {
      // ignore persistence error when store is unavailable
    }
  };

  const rawFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;
  if (rawFetch !== null) {
    const exchangeDeviceSession = (origin, token) => {
      if (inFlightExchange !== null) return inFlightExchange;
      inFlightExchange = (async () => {
        try {
          const res = await rawFetch('/api/auth/access', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { Authorization: `Bearer ${token}` },
          });
          if (res.status === 200) return true;
          if (res.status === 401 || res.status === 403) {
            await clearOriginDeviceToken(origin);
          }
          return false;
        } catch {
          return false;
        } finally {
          inFlightExchange = null;
        }
      })();
      return inFlightExchange;
    };

    const mintOriginDeviceToken = (origin) => {
      if (inFlightMint !== null) return inFlightMint;
      inFlightMint = (async () => {
        try {
          const res = await rawFetch(DEVICE_TOKEN_MINT_PATH, {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              'content-type': 'application/json',
              'x-cairn-browser-auth': '1',
            },
            body: JSON.stringify({ name: 'Cairn Desktop' }),
          });
          if (!res.ok) return false;
          const body = await res.json().catch(() => null);
          if (typeof body?.token === 'string' && body.token.startsWith(DEVICE_TOKEN_PREFIX)) {
            await saveOriginDeviceToken(origin, body.token);
            return true;
          }
          return false;
        } catch {
          return false;
        } finally {
          inFlightMint = null;
        }
      })();
      return inFlightMint;
    };

    window.fetch = async (input, init) => {
      const pageOrigin = currentHttpOrigin();
      if (pageOrigin === null) return rawFetch(input, init);

      let parsedUrl = null;
      try {
        const rawUrl =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : typeof input?.url === 'string'
                ? input.url
                : '';
        if (rawUrl !== '') {
          parsedUrl = new URL(rawUrl, window.location.href);
        }
      } catch {
        parsedUrl = null;
      }

      if (parsedUrl === null) {
        return rawFetch(input, init);
      }

      const pathname = parsedUrl.pathname;
      const method = String(
        init?.method ??
          (typeof input === 'object' && input !== null ? input.method : 'GET') ??
          'GET',
      ).toUpperCase();

      if (parsedUrl.origin !== pageOrigin) {
        return rawFetch(input, init);
      }

      if (pathname === '/api/auth/access' && method === 'POST') {
        const headers = new Headers(
          init?.headers ??
            (typeof Request !== 'undefined' && input instanceof Request
              ? input.headers
              : undefined),
        );
        let injectedDeviceToken = false;
        if (!headers.has('authorization')) {
          const token = await loadOriginDeviceToken(pageOrigin);
          if (token !== null) {
            headers.set('Authorization', `Bearer ${token}`);
            injectedDeviceToken = true;
          }
        }
        const nextInit = { ...init, headers };
        const res = await rawFetch(input, nextInit);
        if (injectedDeviceToken && (res.status === 401 || res.status === 403)) {
          await clearOriginDeviceToken(pageOrigin);
        }
        return res;
      }

      const canRetryRequest =
        pathname.startsWith('/api/') &&
        !NO_AUTO_RETRY_PATHS.has(pathname) &&
        !(typeof Request !== 'undefined' && input instanceof Request && input.bodyUsed);
      const retryClone =
        canRetryRequest && typeof Request !== 'undefined' && input instanceof Request
          ? input.clone()
          : null;

      const res = await rawFetch(input, init);

      if (
        (pathname === '/api/auth/password' || pathname === '/api/auth/clerk') &&
        method === 'POST' &&
        res.ok
      ) {
        autoMintAttemptedOrigin = pageOrigin;
        await mintOriginDeviceToken(pageOrigin);
        return res;
      }

      if (pathname === '/api/auth/signout' && method === 'POST') {
        autoMintAttemptedOrigin = null;
        await clearOriginDeviceToken(pageOrigin);
        return res;
      }

      if (res.status === 401 && canRetryRequest) {
        const token = await loadOriginDeviceToken(pageOrigin);
        if (token !== null) {
          const restored = await exchangeDeviceSession(pageOrigin, token);
          if (restored) {
            return rawFetch(retryClone ?? input, init);
          }
        }
      }

      if (pathname === '/api/auth/session' && method === 'GET' && res.ok) {
        if (autoMintAttemptedOrigin !== pageOrigin) {
          autoMintAttemptedOrigin = pageOrigin;
          const existing = await loadOriginDeviceToken(pageOrigin);
          if (existing === null) {
            await mintOriginDeviceToken(pageOrigin);
          } else {
            await saveOriginDeviceToken(pageOrigin, existing);
          }
        }
      }

      return res;
    };
  }

  let presenceSeq = 0;
  const notifyFailedListeners = new Set();
  const domFocused = () =>
    typeof document === 'undefined'
      ? true
      : !document.hidden && (typeof document.hasFocus !== 'function' || document.hasFocus());
  const toPresenceState = (raw) => ({
    clientId:
      typeof raw?.clientId === 'string' && raw.clientId.trim() !== '' ? raw.clientId : 'tauri-mac',
    mainWindowOpen: typeof raw?.mainWindowOpen === 'boolean' ? raw.mainWindowOpen : true,
    windowFocused: typeof raw?.windowFocused === 'boolean' ? raw.windowFocused : domFocused(),
    screenLocked: Boolean(raw?.locked || raw?.sleeping),
    systemIdleSec:
      typeof raw?.systemIdleSec === 'number' && Number.isFinite(raw.systemIdleSec)
        ? Math.max(0, Math.floor(raw.systemIdleSec))
        : 0,
    ...(typeof raw?.canNotify === 'boolean' ? { canNotify: raw.canNotify } : {}),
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

  let prefsHydrated = false;
  let pendingLocale = null;
  let userChangedThemeEarly = false;

  const applyShellPreferences = (prefs) => {
    if (!prefs || typeof prefs !== 'object') return;
    try {
      if (prefs.locale === 'zh' || prefs.locale === 'en') {
        const prevLocale = window.localStorage.getItem('cairn.locale');
        window.localStorage.setItem('cairn-locale', prefs.locale);
        if (prevLocale !== prefs.locale) {
          window.localStorage.setItem('cairn.locale', prefs.locale);
          window.dispatchEvent(
            new StorageEvent('storage', {
              key: 'cairn.locale',
              oldValue: prevLocale,
              newValue: prefs.locale,
            }),
          );
        }
      }
      if (
        !userChangedThemeEarly &&
        (prefs.theme === 'system' || prefs.theme === 'light' || prefs.theme === 'dark')
      ) {
        const prevTheme = window.localStorage.getItem('cairn-theme');
        if (prevTheme !== prefs.theme) {
          window.localStorage.setItem('cairn-theme', prefs.theme);
          window.dispatchEvent(
            new StorageEvent('storage', {
              key: 'cairn-theme',
              oldValue: prevTheme,
              newValue: prefs.theme,
            }),
          );
        }
      }
    } catch {
      // ignore storage errors on restricted origins
    }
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
      // The menu bar and the tray speak the page's language.
      preferences: () => invoke('get_app_preferences'),
      setLocale: (locale) => {
        if (!prefsHydrated && currentHttpOrigin() !== null) {
          pendingLocale = locale;
          return;
        }
        invoke('set_app_locale', { locale }).catch(() => {});
      },
      setTheme: (theme) => {
        if (!prefsHydrated) {
          userChangedThemeEarly = true;
        }
        invoke('set_app_theme', { theme }).catch(() => {});
      },
      onFullScreenChange: (listener) => {
        if (typeof listener !== 'function') return () => {};
        let last = null;
        const emitIfChanged = (next) => {
          const value = next === true;
          if (last === value) return;
          last = value;
          listener(value);
        };
        const unlisten = listen('cairn:fullscreen', (payload) => {
          emitIfChanged(payload === true);
        });
        let active = true;
        const syncFromWindow = () => {
          const win = tauri()?.window?.getCurrentWindow?.();
          if (!win || typeof win.isFullscreen !== 'function') return;
          Promise.resolve(win.isFullscreen())
            .then((value) => {
              if (active) emitIfChanged(value === true);
            })
            .catch(() => {});
        };
        window.addEventListener('resize', syncFromWindow);
        return () => {
          active = false;
          window.removeEventListener('resize', syncFromWindow);
          unlisten();
        };
      },
    },
    windowControls: {
      setVisible: (visible) => {
        invoke('set_window_controls_visible', { visible: visible === true });
      },
    },
    windowDrag: () => invoke('cairn_start_window_drag'),
    // Windows only: the page's own minimize, maximize and close, and the Snap Layouts target over its maximize.
    windowFrame: {
      control: (action) => invoke('cairn_window_control', { action }),
      isMaximized: async () => (await invoke('cairn_window_is_maximized')) === true,
      onMaximizedChange: (listener) =>
        listen('cairn:window-maximized', (value) => listener(value === true)),
      setSnapTarget: (target) => invoke('cairn_window_snap_target', { target }),
      onSnapPointer: (listener) => listen('cairn:snap-pointer', listener),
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
        const deliveryId =
          typeof payload?.deliveryId === 'string' && payload.deliveryId.trim() !== ''
            ? payload.deliveryId
            : null;
        invoke('send_notification', {
          title: String(payload?.title ?? 'Cairn'),
          body: String(payload?.body ?? ''),
          tag: typeof payload?.tag === 'string' ? payload.tag : null,
          href: typeof payload?.href === 'string' ? payload.href : null,
          deliveryId,
        }).catch(() => {
          if (deliveryId === null) return;
          for (const listener of notifyFailedListeners) {
            try {
              listener(deliveryId);
            } catch {
              void 0;
            }
          }
        });
      },
      dismiss: (tag) => {
        if (typeof tag === 'string' && tag.trim() !== '') {
          invoke('dismiss_notification', { tag }).catch(() => {});
        }
      },
      onFailed: (listener) => {
        if (typeof listener !== 'function') return () => {};
        notifyFailedListeners.add(listener);
        const unlisten = listen('cairn:notify-failed', (deliveryId) => {
          if (typeof deliveryId === 'string' && deliveryId !== '') {
            listener(deliveryId);
          }
        });
        return () => {
          notifyFailedListeners.delete(listener);
          unlisten();
        };
      },
    },
    presence: {
      state: async () => toPresenceState(await invoke('get_presence_state')),
      nextSeq: () => {
        presenceSeq = Math.max(presenceSeq + 1, Date.now());
        return presenceSeq;
      },
      subscribe: (listener) =>
        listen('cairn:presence', (payload) => listener(toPresenceState(payload))),
    },
    tray: {
      state: () => invoke('get_tray_state'),
      subscribe: (listener) => listen('cairn:tray-state', listener),
      publish: (menu) => {
        const items = nativeTrayMenuToTauriItems(menu);
        if (items === null) {
          console.error('[cairn-tauri] invalid tray menu; not replacing the current menu');
          return undefined;
        }
        return invoke('set_tray_menu', { items });
      },
      onOpened: (listener) => listen('cairn:tray-opened', () => listener()),
    },
    host: {
      status: () => invoke('host_status'),
      addRemote: (input) => invoke('host_add_remote', { url: input?.url ?? '' }),
      removeRemote: (id) => invoke('host_remove_remote', { id }),
      pairRemote: ({ origin, code, environmentId, name }) =>
        invoke('host_pair_remote', { origin, code, environmentId: environmentId ?? null, name }),
      saveDeviceToken: (origin, token, environmentId) =>
        invoke('host_save_device_token', { origin, token, environmentId: environmentId ?? null }),
      getDeviceToken: (origin, environmentId) =>
        invoke('host_get_device_token', { origin, environmentId: environmentId ?? null }),
      clearDeviceToken: (origin, environmentId) =>
        invoke('host_clear_device_token', { origin, environmentId: environmentId ?? null }),
      switch: (id, pressedAtMs) => invoke('host_switch', { id, pressedAtMs: pressedAtMs ?? null }),
      setResident: (enabled) => invoke('host_set_resident', { enabled }),
      // The steps of opening or changing the host, with the seconds since they began (host_switch.rs); null when
      // nothing is under way.
      transition: () => invoke('host_transition'),
      onTransition: (listener) => listen('cairn:host-transition', listener),
      discoverLanHosts: (timeoutMs) => invoke('host_discover_lan', { timeoutMs }),
    },
    macosUnlock: {
      status: () => invoke('macos_unlock_status'),
      save: (input) =>
        invoke('macos_unlock_save', {
          username: input?.username ?? null,
          password: input?.password ?? '',
        }),
      clear: () => invoke('macos_unlock_clear'),
    },
    update: {
      state: () => invoke('get_update_state'),
      check: () => invoke('check_for_updates'),
      install: () => invoke('install_update'),
      rollbackNotice: async () => null,
      subscribe: (listener) => listen('cairn:update-state', listener),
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

  const UI_BUSY_DEBOUNCE_MS = 250;
  const COMPOSER_INPUT_SELECTOR = [
    'textarea',
    '[contenteditable]:not([contenteditable="false"])',
    'input:not([type])',
    'input[type=""]',
    'input[type="text"]',
    'input[type="search"]',
    'input[type="url"]',
    'input[type="email"]',
    'input[type="password"]',
    'input[type="tel"]',
    'input[type="number"]',
  ].join(', ');
  let confirmedComposerDirty = null;
  let confirmedDialogOpen = null;
  let lastReportedComposerDirty = null;
  let lastReportedDialogOpen = null;
  let pendingBusySeq = 0;
  let uiBusyDebounceTimer = null;
  const clearUiBusyTimer = () => {
    if (uiBusyDebounceTimer === null) return;
    if (typeof clearTimeout === 'function') {
      clearTimeout(uiBusyDebounceTimer);
    }
    uiBusyDebounceTimer = null;
  };
  const reportUiBusyState = () => {
    try {
      const inputs = document.querySelectorAll(COMPOSER_INPUT_SELECTOR);
      let composerDirty = false;
      for (const el of inputs) {
        const val = typeof el.value === 'string' ? el.value : (el.textContent ?? '');
        if (val.trim().length > 0) {
          composerDirty = true;
          break;
        }
      }
      const dialogOpen =
        document.querySelector('[role="dialog"], [role="alertdialog"], dialog[open]') !== null;
      if (composerDirty === lastReportedComposerDirty && dialogOpen === lastReportedDialogOpen) {
        return;
      }
      const seq = ++pendingBusySeq;
      lastReportedComposerDirty = composerDirty;
      lastReportedDialogOpen = dialogOpen;
      invoke('report_ui_busy_state', { composerDirty, dialogOpen }).then(
        () => {
          if (seq === pendingBusySeq) {
            confirmedComposerDirty = composerDirty;
            confirmedDialogOpen = dialogOpen;
          }
        },
        () => {
          if (seq === pendingBusySeq) {
            lastReportedComposerDirty = confirmedComposerDirty;
            lastReportedDialogOpen = confirmedDialogOpen;
          }
        },
      );
    } catch {
      void 0;
    }
  };
  const scheduleUiBusyReport = () => {
    if (typeof setTimeout !== 'function') {
      reportUiBusyState();
      return;
    }
    clearUiBusyTimer();
    uiBusyDebounceTimer = setTimeout(() => {
      uiBusyDebounceTimer = null;
      reportUiBusyState();
    }, UI_BUSY_DEBOUNCE_MS);
  };
  if (
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function' &&
    typeof document !== 'undefined' &&
    typeof document.querySelectorAll === 'function'
  ) {
    window.addEventListener('input', scheduleUiBusyReport, true);
    window.addEventListener('change', scheduleUiBusyReport, true);
    window.addEventListener('focusin', scheduleUiBusyReport, true);
    window.addEventListener('pagehide', clearUiBusyTimer);
    if (typeof setInterval === 'function') {
      setInterval(reportUiBusyState, 15_000);
    }
  }

  if (currentHttpOrigin() !== null) {
    invoke('get_app_preferences')
      .then((prefs) => {
        prefsHydrated = true;
        if (prefs && (prefs.locale === 'zh' || prefs.locale === 'en')) {
          pendingLocale = null;
          applyShellPreferences(prefs);
        } else if (pendingLocale) {
          const fallback = pendingLocale;
          pendingLocale = null;
          invoke('set_app_locale', { locale: fallback }).catch(() => {});
        }
      })
      .catch(() => {
        prefsHydrated = true;
        if (pendingLocale) {
          const fallback = pendingLocale;
          pendingLocale = null;
          invoke('set_app_locale', { locale: fallback }).catch(() => {});
        }
      });
  }
})();
