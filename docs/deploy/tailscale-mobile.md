# Use Cairn on your devices over Tailscale

Keep one Cairn server on your computer and open it from your own phone or another computer. Tailscale carries the private connection; each browser then signs in to Cairn once, with a pairing code or the sign-in password. No Cloudflare account, public gateway or router port forwarding is needed. The server computer must stay awake and online.

## 1. Start Cairn on the server computer

Install Node.js 22 or 24, pnpm and Git, then run:

```sh
git clone https://github.com/cairn-workspace/cairn.git
cd cairn
pnpm install --frozen-lockfile --ignore-scripts
pnpm start
```

Open `http://127.0.0.1:8787/app` on that computer. Keep authentication enabled: do not set `CAIRN_AUTH=off`. Cairn stores its database and owner token under `~/.cairn` by default (`CAIRN_HOME` overrides it). Keep the owner token private.

A browser on the server computer is signed in already. With the desktop app instead, skip the commands above; its port is part of the address under **Settings → Remote access → Access addresses**, and replaces 8787 below.

## 2. Enable private HTTPS

Install Tailscale on the server computer, sign in, and connect. In the Tailscale admin console, enable MagicDNS and HTTPS certificates under DNS. Then, on the server computer:

```sh
tailscale status
tailscale serve --bg http://127.0.0.1:8787
tailscale serve status
```

If Serve prints an enablement link, open it, enable Serve, and run the command again. Copy the HTTPS address printed by Serve, for example `https://<machine>.<tailnet>.ts.net`. The target should be the running Cairn server on loopback. Do not use Funnel: that publishes a service to the internet. Do not run `tailscale serve reset`, which removes unrelated Serve configuration.

This is the simplest supported setup. Do not restart or reconfigure an already working server just to follow this guide.

## 3. Open it on your phone or another computer

1. Install Tailscale on the other device, sign in to the same tailnet, and connect. Tailnet access rules must allow access to the server's HTTPS port.
2. On the server computer, open **Settings → Remote access** and scan the code under **Pair a new device** with the phone's camera, or use **Copy link**. A code works once and for 5 minutes. You can also open the HTTPS address from Serve with `/app` appended and enter the sign-in password.
3. On iPhone, install the native Cairn iOS app via [SideStore](https://docs.sidestore.io/docs/installation/prerequisites) (initial USB install via `iloader` on macOS/Windows/Linux, enable **Developer Mode** and reboot once, then refresh every 7 days over Wi-Fi with `LocalDevVPN` — no computer needed). For automatic refresh, use [`NRG-Wardog/sidestore-auto-refresh`](https://github.com/NRG-Wardog/sidestore-auto-refresh) or the RoutineHub `@dlshad` **SideStore refresh** shortcut. (If you also run Shadowrocket or Tailscale, disconnect it only during the ~10s refresh.)

   To let an Agent help set up your iPhone over USB from your Mac or Windows PC:
   ```text
   Help me install SideStore and Cairn Mobile on my iPhone over USB using iloader, enable Developer Mode, and set up LocalDevVPN auto-refresh.
   ```

Being on the tailnet does not sign a device in, but it does let it reach the sign-in page, so use Tailscale access rules to narrow who can. A paired device can use your whole Cairn; **Signed-in devices** on the same page revokes one. If you are locked out, run `cairn password` on the server computer for a new password.

## 4. Add another computer as a Runner

Opening Cairn in a browser does not register that computer for agent work. On the computer that should run tasks, install Node.js 22 or 24 and Tailscale, connect to the same tailnet, then run:

```sh
curl -fsSL https://<your-cairn-server>/install-runner.sh | sh
cairn-runner start --server https://<machine>.<tailnet>.ts.net
```

Replace the example address with the server's HTTPS address. Alternatively, open Cairn **at that HTTPS address**, choose Add Runner, and copy its commands. Do not copy a loopback address to another computer: `127.0.0.1` on that computer is not your Cairn server.

Open the printed approval URL in a browser signed in to Cairn, including your phone, and approve the intended Runner. Or enter the printed code under **Settings → Runners → Add Runner**; that needs no browser on the Runner. Link and code are valid for 10 minutes. Use the Tailscale HTTPS URL for approval too, not the server's loopback URL. Wait until the Runner appears online. Its credentials are saved for later `cairn-runner start` calls.

Connect your model ([ChatGPT, API key or endpoint](https://cairne.org/docs/models/), or a [Claude subscription](../getting-started.md#use-your-claude-subscription-on-your-machines)), select the online Runner, and send a small task. The model and tools use your own server/Runner and credentials, not a Cairn-hosted gateway.

## If it does not connect

- No page: confirm both devices are connected to Tailscale, the server is awake, and `tailscale serve status` still points at Cairn.
- Hostname does not resolve: enable MagicDNS and check tailnet access rules. Use the HTTPS hostname from Serve, not a raw IP address.
- Asked to sign in: expected on every device except the server computer. Pair it, or use the sign-in password.
- Pairing code refused: it expired or was used. Open the page again for a new one.
- Runner stays offline: check its `--server` address and Tailscale connection, finish approval, then run `cairn-runner status` or `cairn-runner logs -f` on that computer.
- A VPN or TUN-mode proxy interferes: allow tailnet traffic (`100.64.0.0/10`) to go directly. iOS permits only one VPN-class tunnel at a time.

Background service setup and model/runtime requirements are in [getting started](../getting-started.md); other settings are in [configuration](../configuration.md).
