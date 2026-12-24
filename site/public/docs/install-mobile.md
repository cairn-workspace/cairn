# Install Cairn Mobile on iPhone (macOS & Windows)

> Agent-readable guide served at `https://cairne.org/docs/install-mobile.md`.
> Installs Cairn's native iOS client via **SideStore** + **iloader** + **LocalDevVPN** using a free Apple ID (no paid $99 Apple Developer account required).

## Quick facts & free Apple ID constraints

- **No $99 Apple Developer account needed**: any standard free Apple ID works.
- **3-app active slot cap**: free Apple IDs allow up to 3 active sideloaded apps at once. SideStore occupies 1 slot, leaving 2 slots (Cairn Mobile + 1 other app).
- **7-day signing window**: SideStore re-signs installed apps on-device over Wi-Fi using a loopback VPN (`LocalDevVPN`, or `StosVPN` as an alternative) — no computer required after initial pairing.
- **No APNs push notifications**: free Apple ID provisioning profiles do not include Apple Push Notification service entitlements. Use in-app updates, Slack, or WeChat notifications when you need background alerts.
- **One-time USB setup**: you only need a Mac or Windows PC for the initial USB install and pairing file generation via `iloader`.

## Prerequisites

1. An iPhone running iOS 16 or newer and a USB cable.
2. A Mac (macOS 12+) or Windows 10/11 PC for the one-time setup.
3. The latest Cairn Mobile `.ipa` from [Cairn GitHub Releases](https://github.com/cairn-workspace/cairn/releases).
4. **LocalDevVPN** installed on the iPhone from the App Store (used as the local loopback VPN for SideStore; StosVPN also works if you already use it).

## Step 1: One-time setup on macOS or Windows (`iloader`)

### macOS

1. Download **iloader** from [SideStore / iloader releases](https://github.com/nab138/iloader/releases) (or follow [sidestore.io](https://sidestore.io/)).
2. Connect your iPhone to your Mac over USB and tap **Trust** on the iPhone prompt.
3. Launch `iloader`, sign in with your Apple ID (used only to generate your personal provisioning profile and pairing file), and install **SideStore** onto your iPhone.
4. Confirm `iloader` generates and transfers the device pairing file to SideStore.

### Windows

1. Install **Apple Devices** (or non-Store **iTunes** + **iCloud** from Apple's website) so Windows can communicate with your iPhone over USB.
2. Download **iloader** for Windows from [iloader releases](https://github.com/nab138/iloader/releases) (or follow [sidestore.io](https://sidestore.io/)).
3. Connect your iPhone over USB, tap **Trust** on the iPhone, and confirm the device appears in Apple Devices / iTunes.
4. Run `iloader`, sign in with your Apple ID, install **SideStore**, and generate/import the device pairing file.

## Step 2: Trust developer profile & enable Developer Mode on iPhone

1. Open **Settings → General → VPN & Device Management**, tap your Apple ID under Developer App, and tap **Trust**.
2. Open **Settings → Privacy & Security → Developer Mode**, toggle **Developer Mode** on, and restart the iPhone when prompted. Confirm enabling Developer Mode after reboot.

## Step 3: Install Cairn Mobile inside SideStore

1. Open **LocalDevVPN** on your iPhone and toggle the loopback VPN **On**.
2. Open **SideStore** and import the pairing file if prompted.
3. Download the latest Cairn `.ipa` from [GitHub Releases](https://github.com/cairn-workspace/cairn/releases) onto your iPhone (Files app).
4. In SideStore, tap **My Apps → +**, select the Cairn `.ipa`, and wait for signing and installation to finish.
5. Once Cairn Mobile is installed, you can turn **LocalDevVPN Off** immediately.

## LocalDevVPN / StosVPN + Tailscale or Shadowrocket conflict

iOS permits **only one Packet Tunnel VPN** to be active at a time. That means `LocalDevVPN` (or `StosVPN`) cannot stay connected simultaneously with **Tailscale** or **Shadowrocket**.

- **Do not leave LocalDevVPN always-on.** SideStore only needs `LocalDevVPN` active for roughly **10 seconds once every 7 days** while refreshing app signatures.
- **Turn off Tailscale VPN On Demand** (or pause Shadowrocket On-Demand rules) before refreshing so iOS does not immediately tear down `LocalDevVPN` and reconnect Tailscale mid-refresh.
- As soon as SideStore finishes refreshing, disconnect `LocalDevVPN` and reconnect Tailscale or Shadowrocket.

## Optional: Automate the 7-day refresh with an iOS Personal Automation Shortcut

You can automate the VPN handoff and 7-day refresh using the built-in Apple **Shortcuts** app (Personal Automation triggered on a weekly schedule or when connecting to charger + Wi-Fi):

1. **Disconnect Tailscale / Shadowrocket** (turn off your active VPN tunnel; ensure Tailscale **VPN On Demand** is disabled to avoid contention).
2. **Wait 1–2 seconds** so iOS releases the Packet Tunnel slot cleanly.
3. **Connect LocalDevVPN** (trigger Connect; retry or double-trigger once if iOS reports the tunnel is still switching).
4. **Wait 3–5 seconds** for the loopback tunnel to become ready.
5. **Run SideStore → "Refresh All Apps"**.
6. **Disconnect LocalDevVPN and reconnect Tailscale / Shadowrocket**.

### Community auto-refresh Shortcut references

- **NRG-Wardog/sidestore-auto-refresh**: [https://github.com/NRG-Wardog/sidestore-auto-refresh](https://github.com/NRG-Wardog/sidestore-auto-refresh) — community Shortcut guide and setup notes for unattended SideStore refresh with VPN toggling.
- **RoutineHub `@dlshad`**: [https://routinehub.co/user/dlshad](https://routinehub.co/user/dlshad) — prebuilt SideStore auto-refresh Shortcuts with VPN toggle support.

## Copyable prompt: Let Cairn or your coding agent install Cairn Mobile

Paste the prompt below into Cairn or any coding agent on macOS or Windows:

```text
Read https://cairne.org/docs/install-mobile.md and help me install Cairn Mobile on my iPhone.
First detect whether I am on macOS or Windows, check the prerequisites (USB device visibility, Apple Devices/iTunes on Windows, and iloader availability), download or guide me to iloader and the latest Cairn .ipa from https://github.com/cairn-workspace/cairn/releases, and walk me step-by-step through SideStore installation, Developer Mode, LocalDevVPN pairing, installing the Cairn .ipa, and setting up the optional 7-day auto-refresh Shortcut (handling Tailscale/Shadowrocket VPN switching cleanly). Ask me before any step that needs my Apple ID or iPhone confirmation.
```
