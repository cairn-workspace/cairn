# Tauri shell to NSH shell: feature map

Source: `apps/tauri/src-tauri/src`. "Carried" means implemented in `apps/native`; "dropped" has its reason. Verified on the Mac mini unless noted.

| Tauri feature | NSH shell | Notes |
|---|---|---|
| Main window 1280x820, min 800x600, hidden title bar, traffic lights at x18 | Carried | `nsh.json` window; lights offset y14 in a 44 pt title strip |
| Window state restore | Carried | `restoreBounds` on window `main` |
| Close hides, app keeps running; Dock reopen shows | Carried | `closeOnPress:false`, `Application.setQuitMode('explicit')`, `reopen` |
| Single instance | Carried | `singleInstance:true`; a second launch focuses the window |
| Tray with host, change host, keep-awake, runner, updates, quit | Carried | `src/shell/tray.ts`; page-published items arrive through `set_tray_menu` |
| App menu (About, updates, Change Host, Settings, New Task, Edit with Find, View, History, Window) | Carried | `src/shell/menu.ts`; Edit items carry explicit shortcuts (NSH #6446) |
| Notifications with tag/href/deliveryId and press-to-route | Carried | `src/shell/notifications.ts`; first permission prompt is the owner's click |
| Keep awake (`caffeinate`) | Carried | `src/shell/awake.ts`, capability `process.execute` |
| Updater: background check, idle apply, restore route after restart | Carried | `src/shell/updater.ts`, NSH ed25519 feed |
| Remote hosts, pairing, device tokens, switch journal, change-host confirm | Carried | `src/core/hosts.ts`, `src/shell/hosts.ts`, same `cairn-host.json` |
| `window.cairnDesktop` bridge | Carried | Tauri's `bridge.js` runs unmodified over a `window.__TAURI__` shim (`src/core/bridge.ts`) |
| Locale and theme sync, presence (focus) | Carried | `get_app_preferences`, `set_app_locale`, `get_presence_state` |
| `target=_blank` and external links | Carried | Link policy script plus `classifyLink`; system browser or native route |
| `cairn://` deep links | New | The Tauri shell had no deep-link plugin; NSH `schemes` |
| Local sidecar server and runner on this computer | Dropped | The NSH shell connects to a host; owner decision needed before this ships to the daily app (see report) |
| mDNS LAN discovery | Dropped | Belongs with the local sidecar |
| Keychain unlock (`unlock.rs`) | Dropped | Belongs with the local sidecar |
| Page zoom, devtools menu items | Dropped | NSH WebView has no zoom API; devtools are not a user feature |
| Startup splash window | Dropped | NSH starts in about 0.4 s |
| Presence idle and screen-lock signals | Dropped | NSH exposes no idle/lock API; focus signal only |
| Window drag command | Replaced | NSH has no programmatic drag; the 44 pt title strip is a drag view |
