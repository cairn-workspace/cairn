# Installing Cairn Native macOS App (Ad-Hoc Signed)

The native macOS client (`apps/nsh`) is distributed as a `.dmg` installer signed with an ad-hoc signature (`nsh package --sign -`). It is not notarized with an Apple Developer ID certificate. Installed apps update themselves from the release's signed updater manifest.

## 1. Install

1. Download the `.dmg` for your Mac architecture (`darwin-arm64` for Apple Silicon or `darwin-x64` for Intel) from the `nsh-preview` GitHub Release.
2. Open the `.dmg` and drag **Cairn.app** into **Applications**.

## 2. First Launch (macOS Gatekeeper Bypass)

Because the app uses an ad-hoc signature without Apple notarization, macOS Gatekeeper will block the first launch with an "unidentified developer" or "cannot be verified" prompt.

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

## 3. Migrating from the Legacy Tauri App

The native `nsh` client and its `cairn-runner desktop-host` bridge share the same macOS application data directory as the legacy Tauri app:

- `~/Library/Application Support/com.xiechimon.cairn/cairn-host.json` (saved remote hosts and active host selection)
- `~/Library/Application Support/com.xiechimon.cairn/desktop-device-tokens.json` (saved device tokens, mode `0600`)
- `~/Library/Application Support/com.xiechimon.cairn/desktop-client-id`

Your previously connected hosts and tokens are preserved automatically. If both apps are open at the same time, `desktop-host` checks `runner.lock` before starting the local runner so two apps never spawn competing local runner processes.

## 4. Updates

- Each release publishes one signed updater manifest (`latest.json` and `latest.json.sig`) that lists both macOS architectures (`macos-aarch64` and `macos-x86_64`) with the update archive each one downloads (`Cairn-<version>-macos-<arch>.tar.gz`).
- The app checks that manifest in the background (about five seconds after start, then every six hours), verifies its signature against the public key in `apps/nsh/nsh.json`, and downloads the update without asking.
- Nothing restarts on its own. Once the download is ready the app shows it, and the update installs when you ask for it (the menu, the icon beside usage, or ⌘R) or when you quit after choosing to install on quit.
- A download that does not match the manifest is refused, and an install that cannot replace the app leaves the installed app as it was. There is no trial-boot rollback: if a build turns out bad, install the previous `.dmg` from the release.
