# Self-host Cairn on a NAT VPS (shared IPv4, high ports)

Run Cairn on a budget NAT VPS that shares one IPv4 address across tenants and only exposes high forwarded ports (for example `20000+`), with **no inbound port `80` or `443`**.

For a standard VPS with a dedicated IPv4 and inbound `80`/`443`, see [self-hosted-vps.md](self-hosted-vps.md). To keep the Cairn Server on a home Windows or macOS PC and use the NAT VPS only as a transparent relay with zero data stored at rest, see [nat-vps-relay.md](nat-vps-relay.md).

## Shared IPv4 vs dedicated IPv4

| Feature | Dedicated IPv4 VPS | NAT VPS (shared IPv4) |
|---|---|---|
| Inbound ports `80` / `443` | Open | Unavailable (only assigned high ports such as `20000`–`65535`) |
| ACME TLS challenge | HTTP-01 / TLS-ALPN-01 | Cloudflare DNS-01 (no inbound `80`/`443` needed) |
| Compose file | `infra/compose/docker-compose.yml` | `infra/compose/docker-compose.nat.yml` |
| Public URL | `https://cairn.example.com` | `https://cairn.example.com:<port>` or `http://<shared-ip>:<port>` |

## Prerequisites

- Linux NAT VPS with Docker Engine and Docker Compose plugin (`docker compose version`)
- One forwarded TCP port in `1024..65535` (never `80` or `443`) mapped 1:1 from the public NAT gateway to the VPS port
- For `https-cf` mode: a domain whose DNS zone is on Cloudflare and an API token scoped to `Zone:DNS:Edit` for that zone

## Quick start (1 command)

Clone the repository onto the VPS:

```sh
git clone https://github.com/cairn-workspace/cairn.git ~/cairn
cd ~/cairn
```

### Mode 1: `https-cf` (recommended — domain + Cloudflare DNS-01)

Builds Caddy 2 with `github.com/caddy-dns/cloudflare` (`infra/compose/Dockerfile.caddy-cf`), listens **only** on `:<CAIRN_NAT_PORT>`, issues and renews a real Let's Encrypt certificate via Cloudflare DNS-01 (no port `80`/`443`, unaffected by HTTP-01 or port-80 blocks/ICP restrictions), and keeps `flush_interval -1` for SSE streaming:

```sh
CF_API_TOKEN="<your-cloudflare-dns-edit-token>" \
  ./scripts/ops/deploy/nat-vps-install.sh \
    --mode https-cf \
    --host cairn.example.com \
    --port 24443
```

Point the domain's `A` record at the NAT VPS shared IPv4 (set to **DNS only / grey cloud** in Cloudflare, because Cloudflare's HTTP proxy does not forward arbitrary high ports like `24443`).

### Mode 2: `http-direct` (bare shared IPv4 quick test, no domain)

Publishes `cairn` directly on `<CAIRN_NAT_PORT>:8787` with `CAIRN_REQUIRE_TOKEN=1`, a generated 64-hex `CAIRN_TOKEN`, and a random `CAIRN_PASSWORD`:

```sh
./scripts/ops/deploy/nat-vps-install.sh \
  --mode http \
  --host 203.0.113.10 \
  --port 20001
```

Use `http-direct` only for quick connectivity testing before switching to `https-cf`, because traffic is unencrypted HTTP.

### Interactive mode and dry run

Running `./scripts/ops/deploy/nat-vps-install.sh` with no flags prompts interactively for mode, host, port, and (for `https-cf`) a hidden Cloudflare API token.

To generate and inspect `infra/compose/.env.nat` (`0600`) without touching Docker or the network:

```sh
./scripts/ops/deploy/nat-vps-install.sh \
  --dry-run \
  --mode http \
  --host 203.0.113.10 \
  --port 20001
```

Passing `--no-start` writes `.env.nat` and prints the exact `docker compose` command without launching containers. Re-running the installer preserves an existing `CAIRN_TOKEN` and `CAIRN_PASSWORD` in `.env.nat`.

## What the installer creates

- `infra/compose/.env.nat` (`chmod 600`): stores `CAIRN_MODE`, `CAIRN_NAT_PORT`, `CAIRN_WEB_ORIGIN`, `CAIRN_TOKEN` (64-hex), `CAIRN_PASSWORD`, and either `CAIRN_DOMAIN` + `CF_API_TOKEN` (`https-cf`) or `CAIRN_PUBLIC_HOST` (`http-direct`).
- Docker volume `cairn-data`: holds `/data/server/server.db`, `owner-password.json`, and secrets across rebuilds.
- Docker volumes `caddy-nat-data` and `caddy-nat-config` (`https-cf` only): persist the DNS-01 certificate across restarts.

After the health check passes, the script prints:

- Exact browser / `apps/nsh` URL (`<origin>/app`)
- Exact Runner enrollment command: `cairn-runner start --server "<origin>"`
- Office-network port test commands

## Office-network outbound checks

Some corporate networks block outbound connections to high ports (`20000+`). Run these from your office workstation before relying on a NAT VPS port:

macOS / Linux:

```sh
curl -fsS -o /dev/null -w "%{http_code}\n" "https://cairn.example.com:24443/app"
```

Windows PowerShell:

```powershell
Test-NetConnection -ComputerName "cairn.example.com" -Port 24443
```

If outbound high ports are blocked on your network, pick a port your firewall allows (or use a dedicated IPv4 VPS with `443` / the SSH reverse tunnel appendix below).

## Appendix: Optional `ssh -N -R` reverse tunnel

If you want to expose a locally bound Cairn instance (or a NAT VPS port) through another server you control that has a public IPv4 or open port:

```sh
ssh -N -R 24443:127.0.0.1:8787 -o ServerAliveInterval=30 -o ServerAliveCountMax=3 user@relay-host.example.com
```

On the relay host, enable `GatewayPorts clientspecified` (only if binding publicly; otherwise keep `127.0.0.1:24443` behind a local reverse proxy). For always-on reconnect, manage the tunnel with `systemd` or `autossh`.
