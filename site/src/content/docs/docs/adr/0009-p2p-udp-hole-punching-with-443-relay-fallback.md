---
title: "ADR-0009: P2P UDP Hole-Punching with Sub-Second 443 WSS E2EE Relay Fallback"
description: "Cairn currently streams desktop/mobile control traffic over LAN, Tailnet, SSH tunnels, or the 443 WSS Noise_NK blind relay (packages/shared/src/e2ee-relay/ a..."
---

- **Status**: Accepted
- **Date**: 2026-12-24
- **Related**: [ADR-0004: Outbound-Only Runner WebSocket](/docs/adr/0004-outbound-only-runner-websocket/), [Remote Access Tunnels](../remote-access-tunnels.md)

## Context

Cairn currently streams desktop/mobile control traffic over LAN, Tailnet, SSH tunnels, or the 443 WSS Noise_NK blind relay (`packages/shared/src/e2ee-relay/` and `infra/workers/relay-worker/`). Routing high-throughput desktop streaming and terminal traffic through a cloud relay increases latency and relay egress costs when peers can reach each other directly over UDP. At the same time, corporate firewalls, symmetric NATs, and cross-border ISP UDP throttling require a guaranteed sub-second fallback to the 443 WSS E2EE relay.

## Decision

1. **Select `iroh` (MIT/Apache-2.0 Rust QUIC P2P + built-in relay)** over WebRTC ICE/STUN/TURN-443 for direct UDP hole-punching without rolling custom NAT traversal.
2. **Pair `iroh` with Cairn's existing 443 WSS Noise_NK E2EE relay via a sub-second fallback controller** (`packages/shared/src/e2ee-relay/p2p-fallback.ts`) and register `p2p_udp` ahead of `ssh` and `relay` in `TRANSPORT_PRIORITY_ORDER` (`packages/shared/src/e2ee-relay/transport-race.ts`).
3. **Short-circuit immediately** to the 443 WSS E2EE relay when the detected NAT profile is `udp_blocked` or `symmetric`, and cap the UDP hole-punch fallback budget strictly below 1 second (`DEFAULT_P2P_FALLBACK_BUDGET_MS = 650`, `MAX_SUBSECOND_FALLBACK_MS = 950`).

## Alternatives Considered

| Criterion | `iroh` (Rust QUIC P2P + HTTP/443 relay) | WebRTC ICE/STUN/TURN-443 (`libwebrtc` / `webrtc-rs`) |
|---|---|---|
| Rust / `apps/nsh` / Daemon integration | Native pure-Rust crate with direct QUIC streams and ALPN multiplexing; fits `apps/nsh` Rust host cleanly | Requires SDP signaling, DTLS/SRTP/SCTP data-channel stack, and separate TURN server operations |
| NAT traversal rate | ~85-92% direct UDP hole-punching on full/restricted-cone NAT via QAD + relay-assisted coordination | ~85-92% direct UDP via STUN/ICE; symmetric NAT and UDP-blocked networks still require TURN-443 |
| Binary size impact | ~3-5 MB stripped Rust binary overhead | ~15-30 MB for `libwebrtc` C++ bindings (~6-9 MB for `webrtc-rs`) |
| China connectivity | Self-hostable lightweight HTTP/443 relay nodes in HK/SG/JP plus Cairn's 443 WSS blind relay; sub-second fallback avoids cross-border UDP QoS stalls | TURN-443 requires stateful UDP/TLS media relays with higher operational footprint under UDP throttling |
| **Verdict** | **Chosen** | Rejected |

## Consequences

- `packages/shared/src/e2ee-relay/p2p-fallback.ts` enforces strict `wss://` port 443 relay URLs, sub-second fallback budgets, immediate NAT-profile short-circuiting, mid-session `handleDirectDrop()` failover, and opportunistic `attemptP2pUpgrade()`.
- Future native `apps/nsh` / daemon integration plugs `iroh` socket probes directly into `P2pTransportAdapters` without changing upper-layer failover semantics or the Noise_NK E2EE relay protocol.

## Verification

- `pnpm --filter @cairn/shared exec vitest run test/p2p-fallback.test.ts test/e2ee-relay.test.ts` verifies transport priority ordering, strict 443 WSS URL validation, direct P2P selection, sub-second timeout/error/NAT-profile fallback, and mid-session failover/upgrade.
