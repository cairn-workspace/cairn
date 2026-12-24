# Cairn Self-Hostable E2EE Relay (Cloudflare Workers + Durable Objects)

This package deploys a blind WebSocket relay for Cairn's `Noise_NK_25519_ChaChaPoly_SHA256` end-to-end encrypted remote access transport.

- **Zero plaintext visibility**: All application payloads are encrypted end-to-end between the Cairn host and client before entering the relay.
- **No inbound ports or VPN required**: Works across residential NATs and mobile carrier networks.

## Deploy with Wrangler

```bash
cd infra/workers/relay-worker
npx wrangler deploy
```

Once deployed, point your Cairn host relay setting to `wss://<your-worker>.workers.dev/v1`.
