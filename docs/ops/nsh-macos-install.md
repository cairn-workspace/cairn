# Installing Cairn Native macOS App (Self-Signed)

The native macOS client (`apps/nsh`) is distributed as a `.dmg` installer signed with Cairn's own certificate ([Mac app signing certificate](desktop-signing.md)), so the permissions macOS was given survive updates. It is not notarized with an Apple Developer ID certificate. Installed apps update themselves from the release's signed updater manifest.

## 1. Install

1. Download the `.dmg` for your Mac architecture (`darwin-arm64` for Apple Silicon or `darwin-x64` for Intel) from the `nsh-preview` GitHub Release.
2. Open the `.dmg` and drag **Cairn.app** into **Applications**.

## 2. First Launch (macOS Gatekeeper Bypass)

Because the app is signed without Apple notarization, macOS Gatekeeper will block the first launch with an "unidentified developer" or "cannot be verified" prompt.

Allow it using either option:

- **System Settings (recommended):**
  1. Attempt to open **Cairn.app** once and click **Done** on the Gatekeeper alert.
  2. Open **System Settings > Privacy & Security**, scroll to the **Security** section, and click **Open Anyway** next to the Cairn notice.
  3. Confirm with Touch ID or your macOS password.
- **Terminal:**
  ```bash
  xattr -dr com.apple.quarantine /Applications/Cairn.app
  open /Applications/Cairn.app
  ```

## 3. Using Cairn without a server

The app carries its own server, Runner and Node (`Cairn.app/Contents/Resources/local-host`). This is the default: choose **开始使用** on the first page, with no account and no sign-in. The app starts the server and Runner on this Mac, keeps them in its data directory, and starts them again at each launch. They stop when the app quits or when you sign out. Signing in to another server stops them.

To move to a server later, open **设置 > 通用 > 账号与连接 > 搬到服务器…** and sign in to an empty Cairn server. Conversations, tasks, projects, skills and credentials are copied there, the copy on this Mac stays, and this Mac keeps running tasks for that server while the app is open (**在这台 Mac 上执行任务** turns that off). A server that already holds data is refused and nothing is copied.

To use an existing server from the start, choose **连接到已有的服务器** on the first page. You sign in once; the app remembers it.

## 4. Migrating from the Legacy Tauri App

The native `nsh` client and its `cairn-runner desktop-host` bridge share the same macOS application data directory as the legacy Tauri app:

- `~/Library/Application Support/com.xiechimon.cairn/cairn-host.json` (saved remote hosts and active host selection)
- `~/Library/Application Support/com.xiechimon.cairn/desktop-device-tokens.json` (saved device tokens, mode `0600`)
- `~/Library/Application Support/com.xiechimon.cairn/desktop-client-id`

Your previously connected hosts and tokens are preserved automatically, and the native app never changes which host the legacy app has active. It starts a local server only when no other Cairn app holds `runner.lock` in that directory; otherwise it asks you to quit the other app.

## 5. Updates

- Each release publishes one signed updater manifest (`latest.json` and `latest.json.sig`) that lists both macOS architectures (`macos-aarch64` and `macos-x86_64`) with the update archive each one downloads (`Cairn-<version>-macos-<arch>.tar.gz`).
- The app checks that manifest in the background (about five seconds after start, then every hour), verifies its signature against the public key in `apps/nsh/nsh.json`, and downloads the update without asking. An app on the previous release downloads a small patch instead of the whole archive.
- Nothing restarts on its own. Once the download is ready the update installs when you quit, without asking, and the next launch is the new version. To have it at once, choose restart and update (the menu, the icon beside usage, or ⌘R).
- A download that does not match the manifest is refused, and an install that cannot replace the app leaves the installed app as it was. There is no trial-boot rollback: if a build turns out bad, install the previous `.dmg` from the release.
