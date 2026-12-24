# Installing Cairn Native Windows App (Unsigned)

The native client (`apps/nsh`) ships for Windows as an unsigned `.zip` (`Cairn-<version>-windows-x86_64.zip`) holding the app's `.exe` and its bundle. It is not signed with an Authenticode certificate.

## 1. Install

1. Download `Cairn-<version>-windows-x86_64.zip` from the `nsh-preview` GitHub Release.
2. Extract it into a directory you can write to (for example `%LOCALAPPDATA%\Cairn`) and open `Cairn.exe`.

## 2. First Launch (SmartScreen)

Because the app is unsigned, Windows SmartScreen shows "Windows protected your PC". Choose **More info > Run anyway**.

## 3. Using Cairn without a server

The app carries its own server, Runner and Node in the `local-host` folder beside `Cairn.exe`. Choose **开始使用** on the first page; there is no account and no sign-in. Moving to a server later works as on macOS. Its data is in `%APPDATA%\com.xiechimon.cairn`.

## 4. Updates

Updates behave exactly as on macOS: the app checks the release's signed updater manifest in the background, downloads the update, and installs it when you quit. The manifest's Windows entry is `windows-x86_64`, and its signature is verified with the public key in `apps/nsh/nsh.json`.
