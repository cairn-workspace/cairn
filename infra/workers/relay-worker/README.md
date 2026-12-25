# Cairn Self-Hostable E2EE Relay (Cloudflare Workers + Durable Objects)

This package deploys a hardened blind WebSocket relay for Cairn's `Noise_NK_25519_ChaChaPoly_SHA256` end-to-end encrypted remote access transport.

- **Zero plaintext visibility**: All application payloads are encrypted end-to-end between the Cairn host and client before entering the relay.
- **Nearest-region routing & failover**: `LOCATION_HINT=auto` places Durable Objects near the caller's Cloudflare continent (or `X-Cairn-Region`) and falls back gracefully if a hint is unavailable.
- **Signed token authentication**: Optional `RELAY_REGISTRATION_KEY` + `RELAY_TOKEN_SECRET` gate `POST /v1/register` and enforce room- and role-scoped HMAC-SHA256 tokens on `/v1/rooms/:roomId`.
- **Weak-network resilience**: Buffers encrypted frames for `RESUME_GRACE_S` (default 30s, capped at 64 frames / 1 MiB) during brief mobile/Wi-Fi handoffs and closes stalled peers exceeding backpressure limits (`1013`).

## 1. Deploy to Cloudflare Workers

```bash
cd infra/workers/relay-worker
npx wrangler secret put RELAY_REGISTRATION_KEY
npx wrangler secret put RELAY_TOKEN_SECRET
npx wrangler deploy
```

Point Cairn's host relay setting to `wss://<your-worker>.workers.dev/v1`.

## 2. Self-Host with Docker + Caddy (Auto HTTPS)

```bash
cd infra/workers/relay-worker
docker build -t cairn-e2ee-relay .
docker run -d --name relay -p 8787:8787 \
  -e RELAY_REGISTRATION_KEY=your-reg-key \
  -e RELAY_TOKEN_SECRET=your-token-secret \
  -e RESUME_GRACE_S=30 \
  cairn-e2ee-relay
```

Pair with the included `Caddyfile` (`RELAY_DOMAIN=relay.example.com`) for automatic TLS termination.

## 3. Local Tests

```bash
node --test infra/workers/relay-worker/src/worker.test.ts
```

See `docs/remote-access-tunnels.md` for how the relay fits into Cairn's transport priority order.
