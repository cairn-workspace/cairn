# Cairn Self-Hostable E2EE Relay (Cloudflare Workers + Durable Objects)

This package deploys a blind WebSocket relay for Cairn's `Noise_NK_25519_ChaChaPoly_SHA256` end-to-end encrypted remote access transport.

- **Zero plaintext visibility**: All application payloads are encrypted end-to-end between the Cairn host and client before entering the relay.
- **No inbound ports or VPN required**: Works across residential NATs and mobile carrier networks.

## 3-Step Self-Hosted Deploy

1. **Deploy with Wrangler**:
   ```bash
   cd infra/workers/relay-worker && npx wrangler deploy
   ```
2. **Point Cairn to your worker**:
   Copy the deployed endpoint and set your Cairn host relay setting to `wss://<your-worker>.workers.dev/v1`.
3. **Free tier & zero-plaintext privacy**:
   Running your own worker uses your personal Cloudflare free tier instead of a shared relay. Traffic is encrypted end-to-end with `Noise_NK_25519_ChaChaPoly_SHA256`, so the relay never sees plaintext payloads.

See `docs/remote-access-tunnels.md` for how the relay fits into Cairn's transport priority order.
