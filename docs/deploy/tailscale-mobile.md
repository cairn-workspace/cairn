# Use Cairn on your devices over Tailscale

Keep one Cairn server on your computer and open it from your own phone or another computer. Tailscale carries the private connection and has already authenticated the device, so every device on your tailnet opens Cairn as the owner with no password or pairing code. No Cloudflare account, public gateway or router port forwarding is needed. The server computer must stay awake and online.

## 1. Start Cairn on the server computer

Install Node.js 22 or 24, pnpm and Git, then run:

```sh
git clone https://github.com/xiechimon/cairn.git
cd cairn
pnpm install --frozen-lockfile --ignore-scripts
pnpm start
```

Open `http://127.0.0.1:8787/app` on that computer. Keep authentication enabled: do not set `CAIRN_AUTH=off`. Cairn stores its database and owner token under `~/.cairn` by default (`CAIRN_HOME` overrides it). Keep the owner token private.

A browser on the server computer opens Cairn as the owner with no password.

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
2. On the other device, open the HTTPS address from Serve with `/app` appended. Cairn opens straight away as the owner: Tailscale has already verified the device, so there is no password and no pairing code.
3. On iPhone, optionally use Safari's Add to Home Screen. iOS web push requires the installed web app, not an ordinary browser tab.

Every device and person on your tailnet is the owner of this server, so keep the tailnet to your own devices and use Tailscale access rules to narrow it. Tagged devices and devices shared in from another tailnet are not recognised and still sign in with the server's sign-in password (`cairn password`).

## 4. Add another computer as a Runner

Opening Cairn in a browser does not register that computer for agent work. On the computer that should run tasks, install Node.js 22 or 24 and Tailscale, connect to the same tailnet, then run:

```sh
curl -fsSL https://<your-cairn-server>/install-runner.sh | sh
cairn-runner start --server https://<machine>.<tailnet>.ts.net
```

Replace the example address with the server's HTTPS address. Alternatively, open Cairn **at that HTTPS address**, choose Add Runner, and copy its commands. Do not copy a loopback address to another computer: `127.0.0.1` on that computer is not your Cairn server.

Open the printed approval URL in a browser on your tailnet, including your phone, and approve the intended Runner. Use the Tailscale HTTPS URL for approval too, not the server's loopback URL. Wait until the Runner appears online. Its credentials are saved for later `cairn-runner start` calls. A headless Runner can instead use the API-key command shown under Add Runner.

Connect your model as described in [getting started](../getting-started.md#use-your-claude-subscription-on-your-machines), select the online Runner, and send a small task. The model and tools use your own server/Runner and credentials, not a Cairn-hosted gateway.

## If it does not connect

- No page: confirm both devices are connected to Tailscale, the server is awake, and `tailscale serve status` still points at Cairn.
- Hostname does not resolve: enable MagicDNS and check tailnet access rules. Use the HTTPS hostname from Serve, not a raw IP address.
- Asked for a password: the request did not arrive through Tailscale Serve (or the device is tagged or shared); use the sign-in password from `cairn password`.
- Runner stays offline: check its `--server` address and Tailscale connection, finish approval, then run `cairn-runner status` or `cairn-runner logs -f` on that computer.
- A VPN or TUN-mode proxy interferes: allow tailnet traffic (`100.64.0.0/10`) to go directly. iOS permits only one VPN-class tunnel at a time.

Tailscale identity is checked against the local Tailscale client (`tailscale whois`) before it signs anyone in; writes need same-origin proof. Background service setup and model/runtime requirements are in [getting started](../getting-started.md); other settings are in [configuration](../configuration.md).
