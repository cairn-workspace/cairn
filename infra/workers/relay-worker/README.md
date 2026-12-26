# Cairn Self-Hostable E2EE Relay (Cloudflare Workers / Docker / Node)

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cairn-workspace/cairn/tree/main/infra/workers/relay-worker)

This package deploys a hardened blind WebSocket relay for Cairn's `Noise_NK_25519_ChaChaPoly_SHA256` end-to-end encrypted remote access transport.

- **Hosted default**: Cairn defaults `CAIRN_RELAY_URL` to `wss://relay.cairne.org/v1` (deployed via `wrangler.production.toml`). Set `CAIRN_RELAY_URL=off` (or `""`) to opt out, or deploy your own relay using any option below.
- **Zero plaintext visibility**: All application payloads are encrypted end-to-end between the Cairn host and client before entering the relay.
- **Nearest-region routing & failover**: `LOCATION_HINT=auto` places Durable Objects near the caller's Cloudflare continent (or `X-Cairn-Region`) and falls back gracefully if a hint is unavailable.
- **Signed token authentication**: Optional `RELAY_REGISTRATION_KEY` + `RELAY_TOKEN_SECRET` gate `POST /v1/register` and enforce room- and role-scoped HMAC-SHA256 tokens on `/v1/rooms/:roomId`.
- **Weak-network resilience**: Buffers encrypted frames for `RESUME_GRACE_S` (default 30s, capped at 64 frames / 1 MiB) during brief mobile/Wi-Fi handoffs and closes stalled peers exceeding backpressure limits (`1013`).

## 1. One-Click Deploy to Cloudflare Workers

Click the button above, or deploy via CLI:

```bash
cd infra/workers/relay-worker
npx wrangler secret put RELAY_REGISTRATION_KEY
npx wrangler secret put RELAY_TOKEN_SECRET
npx wrangler deploy
```

Point Cairn's server environment variable `CAIRN_RELAY_URL` to `wss://<your-worker>.workers.dev/v1`.

## 2. Self-Host with Docker Compose + Caddy (Auto HTTPS)

```bash
cd infra/workers/relay-worker
RELAY_DOMAIN=relay.example.com \
RELAY_REGISTRATION_KEY=your-reg-key \
RELAY_TOKEN_SECRET=your-token-secret \
docker compose up -d --build
```

The container runs the zero-dependency production Node server (`src/node-server.ts`) directly behind Caddy automatic TLS termination.

## 3. Standalone Node Server

```bash
cd infra/workers/relay-worker
PORT=8787 \
RELAY_REGISTRATION_KEY=your-reg-key \
RELAY_TOKEN_SECRET=your-token-secret \
node src/node-server.ts
```

## 4. Local Tests

```bash
pnpm exec vitest run infra/workers/relay-worker/src/worker.test.ts
```

See `docs/remote-access-tunnels.md` for how the relay fits into Cairn's transport priority order.
