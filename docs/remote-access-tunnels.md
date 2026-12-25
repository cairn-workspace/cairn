# Remote Access Transports & Optional Tunnels

Cairn supports multiple remote access transports on the same host record and automatically races candidates in priority order (`lan` → `tailnet` → `ssh` → `relay` → `direct`) on launch and network transitions:

1. **LAN Direct / mDNS**: Fastest path when on the same local network.
2. **Tailscale P2P (`tailnet`)**: Direct encrypted WireGuard peer-to-peer connection when both devices share a tailnet.
3. **SSH Tunnel (`ssh://user@host[:port]?serverPort=8787`)**: Reuses your local OpenSSH `~/.ssh/config` and `ssh-agent` to forward `127.0.0.1:<localPort>` to the remote Cairn server without opening public ports.
4. **Built-in E2EE Relay (`Noise_NK_25519_ChaChaPoly_SHA256`)**: Zero-port-forwarding blind WebSocket relay with 64-bit monotonic anti-replay counters and 65KB frame chunking. Self-hostable on Cloudflare Workers via `infra/workers/relay-worker`.

## Self-Hosted E2EE Relay (Cloudflare Workers)

Deploy your own blind WebSocket relay in three steps:

1. **Deploy the worker**:
   ```bash
   cd infra/workers/relay-worker && npx wrangler deploy
   ```
2. **Copy the WebSocket endpoint into Cairn**:
   Wrangler prints a `https://<your-worker>.workers.dev` URL. Set your Cairn host relay address to `wss://<your-worker>.workers.dev/v1`.
3. **Why self-host**:
   Each user runs the relay on their own free Cloudflare Workers tier with zero shared bandwidth limits. All payloads are encrypted end-to-end with `Noise_NK_25519_ChaChaPoly_SHA256` before leaving the device, so the relay only forwards ciphertext (zero-plaintext privacy).

See `infra/workers/relay-worker/README.md` for package details.

## Optional Public HTTPS Tunnels

### Cloudflare Tunnel (`cloudflared`)

```bash
cloudflared tunnel --url http://127.0.0.1:8787
```

Add the resulting `https://*.trycloudflare.com` (or your named Cloudflare Tunnel hostname) as a `direct` endpoint on your host record.

### Tailscale Funnel

```bash
tailscale funnel 8787
```

Exposes the local Cairn server over a managed Tailscale HTTPS URL (`https://<node>.<tailnet>.ts.net`). Always enable owner password or device pairing authentication before exposing a public tunnel.
