# Scoped Public Webhook Ingress (`/api/webhook/*`)

Cairn's control plane (`/api/*`) should remain isolated on your private network (localhost or Tailscale). When external services (GitHub, Linear, CI, Sentry, or custom scripts) need to trigger Cairn automations, expose **only** `/api/webhook/*` to the public internet and forward it to `http://127.0.0.1:8787`.

## 1. Tailscale Funnel (path-scoped)

```bash
tailscale funnel --bg --set-path /api/webhook http://127.0.0.1:8787/api/webhook
```

Only requests under `https://<machine>.<tailnet>.ts.net/api/webhook/*` reach Cairn. All other `/api/*` routes return `404` on the public Funnel endpoint.

## 2. Cloudflare Tunnel (`cloudflared`)

```yaml
ingress:
  - hostname: hooks.example.com
    path: ^/api/webhook/.*$
    service: http://127.0.0.1:8787
  - service: http_status:404
```

## 3. Caddy Reverse Proxy

```caddyfile
hooks.example.com {
  handle /api/webhook/* {
    reverse_proxy 127.0.0.1:8787
  }
  handle {
    respond "Not Found" 404
  }
}
```

## 4. HMAC-SHA256 Signing & Verification Test

Every schedule webhook uses a high-entropy token (`/api/webhook/schedule/<token>`). Event webhooks (`/api/webhook/events/<source>`) verify HMAC-SHA256 signatures via `X-Hub-Signature-256` / `X-Cairn-Signature-256`.

### Positive test (valid token)

```bash
curl -i -X POST "https://hooks.example.com/api/webhook/schedule/<token>" \
  -H "Content-Type: application/json" \
  -d '{"event":"cairn.test"}'
```

### Negative control (unknown token or invalid signature must return HTTP 401)

```bash
curl -i -X POST "https://hooks.example.com/api/webhook/schedule/invalid-token" \
  -H "Content-Type: application/json" \
  -d '{"event":"cairn.test"}'
```

Expected response: `HTTP/1.1 401 Unauthorized` with `{"error":"unknown webhook token"}`.
