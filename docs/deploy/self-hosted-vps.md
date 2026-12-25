# Self-host Cairn on a VPS with Docker Compose

Run the single-tenant Cairn server behind Caddy automatic HTTPS on any Linux VPS with Docker, while your Mac or Linux Runners connect back to it.

On a shared-IPv4 NAT VPS without inbound ports `80`/`443` (high ports such as `20000+` only), use the dedicated guide instead: [nat-vps.md](nat-vps.md).

## On your own computer, with Docker Desktop

No domain or Caddy is needed. From a checkout of this repository:

```sh
docker build -f infra/docker/Dockerfile -t cairn:local .
docker run -d --name cairn --restart unless-stopped -p 127.0.0.1:8787:8787 -v cairn-data:/data \
  -e CAIRN_TOKEN="$(openssl rand -hex 32)" cairn:local
docker exec cairn cairn password
```

The last command prints the password to sign in with at `http://127.0.0.1:8787`. All data is in the `cairn-data` volume: restarting keeps it, `docker volume rm cairn-data` deletes it for good. Everything below is for a server other computers reach over the internet.

## Prerequisites

- A Linux VPS with Docker Engine and the Docker Compose plugin (`docker compose version`)
- A domain or subdomain (`A` / `AAAA` DNS record) pointing to the VPS IP
- Ports `80/tcp`, `443/tcp`, and `443/udp` reachable from the internet so Caddy can obtain and renew TLS certificates
- Git on the VPS if building the image from a checkout of this repository

## 1. Configure environment

Clone the repository onto the VPS and create `infra/compose/.env` from the example file:

```sh
git clone https://github.com/cairn-workspace/cairn.git ~/cairn
cd ~/cairn/infra/compose
cp .env.example .env
```

Generate a 64-character hex owner token and fill in `CAIRN_DOMAIN` and `CAIRN_TOKEN`:

```sh
openssl rand -hex 32
```

Restrict `.env` permissions so other users on the host cannot read the token:

```sh
chmod 600 .env
```

Minimal required values in `infra/compose/.env` (also set `CAIRN_PASSWORD` to an initial browser sign-in password of at least 8 characters):

```sh
CAIRN_DOMAIN=cairn.example.com
CAIRN_TOKEN=<output from openssl rand -hex 32>
CAIRN_PASSWORD=<at least 8 characters>
```

Keep `CAIRN_TOKEN` in a password manager as well; Docker Compose passes it into the container, where `CAIRN_REQUIRE_TOKEN=1` refuses startup if the token is empty. On first boot, when no password exists in `/data/owner-password.json`, Cairn hashes `CAIRN_PASSWORD` into `/data/owner-password.json` (`0600`); later restarts preserve any password you change in **Settings → Remote access → Sign-in password** or via `cairn password`.

## 2. Build and start Cairn + Caddy

From `infra/compose`:

```sh
docker compose up -d --build
```

Verify both services stay healthy:

```sh
docker compose ps
docker compose logs -f cairn caddy
```

Wait until Caddy acquires the certificate and `https://$CAIRN_DOMAIN/app` loads in your browser. Both containers use `restart: unless-stopped`, so they come back automatically after host reboots.

## 3. Sign in from your browser and enroll a Runner

Open `https://<your-domain>/app` in your browser and sign in with the `CAIRN_PASSWORD` you set in `infra/compose/.env`. If you left `CAIRN_PASSWORD` unset or want to generate a new random sign-in password inside the running container, run:

```sh
docker compose exec cairn cairn password
```

You can change the sign-in password later under **Settings → Remote access → Sign-in password**.

To sign in another browser or mobile device without sharing the owner token, mint a one-time pairing link with `CAIRN_TOKEN` and open `https://<your-domain>/app#pair=<code>&env=<environmentId>` using the returned fields:

```sh
curl -s -X POST \
  -H "Authorization: Bearer $(grep '^CAIRN_TOKEN=' .env | cut -d= -f2-)" \
  "https://$(grep '^CAIRN_DOMAIN=' .env | cut -d= -f2-)/api/remote/pairing"
```

On each Mac or Linux machine where tasks execute, install the Runner once (`curl -fsSL https://<your-cairn-server>/install-runner.sh | sh`) and enroll the Runner against the VPS origin:

```sh
cairn-runner start --server "https://<your-domain>"
```

The command prints an authorization link and an 8-character approval code (`XXXX-XXXX`). Open the link in your signed-in browser or enter the 8-character code in **Settings -> Machines -> Add machine** to approve it; on a headless server without a browser, open that link or enter the code from your signed-in browser elsewhere, or confirm the printed `enroll=` ID with `POST /api/machine/enroll/confirm` using `CAIRN_TOKEN`.

## 4. Backups and optional Litestream WAL replication

All server state lives in the named Docker volume `cairn-data` mounted at `/data`:

- **Whole-account portable archive**: export an atomic `.tar.gz` archive anytime from **Settings -> Account -> Data and backups** (`POST /api/server/backup/export`). You can import that same archive on another self-hosted host or Cairn Cloud instance without losing repos or encrypted credentials.
- **Continuous SQLite WAL replication (optional)**: set `CAIRN_LITESTREAM_BUCKET`, `LITESTREAM_ACCESS_KEY_ID`, and `LITESTREAM_SECRET_ACCESS_KEY` (plus `CAIRN_LITESTREAM_ENDPOINT`, `CAIRN_LITESTREAM_PATH`, and `CAIRN_LITESTREAM_REGION` for R2/Tigris/MinIO) in `infra/compose/.env` and restart with `docker compose up -d`. The compose template sets `stop_grace_period: 30s` so `SIGTERM` drains HTTP/SSE sockets and flushes the final WAL frame. Because `secretbox.key` sits alongside `server.db` under `/data/server`, also back up `cairn-data` or keep a whole-account export.

## 5. Upgrade cleanly

From the repository checkout on the VPS, the `cairn` directory you cloned in step 1:

```sh
cd ~/cairn
git pull --ff-only
cd infra/compose
docker compose up -d --build
docker compose ps
```

All server state lives in the `cairn-data` volume, so rebuilding the image keeps your account, and the server applies any pending schema migrations itself on start. Watch the first start of a new version until both services are healthy:

```sh
docker compose logs -f cairn
```

Before upgrading, export a whole-account archive (step 4) and take a snapshot of `cairn-data` with Cairn stopped if you need to be able to roll back in place. If Cairn exits instead of turning healthy, check its logs, stop the failed deployment, restore the pre-upgrade volume snapshot, and rebuild from the previous release. Do not run the older image against a volume the new version has already migrated.

## Troubleshooting

- **`cairn` container exits immediately with code 1**: `CAIRN_REQUIRE_TOKEN=1` requires non-empty `CAIRN_TOKEN` in `infra/compose/.env` (the container never generates a default token on a non-loopback server). Check `docker compose logs cairn`.
- **HTTPS handshake or ACME challenge fails**: verify DNS resolves `CAIRN_DOMAIN` to the VPS and host/cloud firewall allows inbound TCP `80` and `443`.
- **Sign-in returns 403 behind your own reverse proxy or a nonstandard port**: the Compose template sets the allowed browser origin to `https://<CAIRN_DOMAIN>`. If your proxy exposes a different origin, keep `CAIRN_DOMAIN` as the hostname Caddy serves and create `infra/compose/compose.override.yaml` next to `docker-compose.yml`:

  ```yaml
  services:
    cairn:
      environment:
        CAIRN_WEB_ORIGIN: https://cairn.example.com:8443
  ```

  Replace the example with the exact origin in your browser (scheme, hostname, and non-default port, without `/app`). If you already use a Compose override file, add the setting to that file instead. Run `docker compose up -d` from `infra/compose` to recreate Cairn with the new setting.

- **Real-time task logs stall behind custom proxies**: `infra/compose/Caddyfile` configures `flush_interval -1` for SSE responses. Keep unbuffered streaming enabled if you place another reverse proxy or CDN in front of Caddy.
