---
title: "ADR-0009: P2P UDP 打洞与亚秒级 443 WSS 端到端加密中继回退"
description: "对比 iroh（Rust QUIC P2P）与 WebRTC ICE/STUN/TURN-443，选定 iroh 并配合 Cairn 现有 443 WSS Noise_NK 盲中继实现亚秒级自动回退。"
---

- **状态**：已采纳（Accepted）
- **日期**：2026-12-24
- **关联专题**：[ADR-0004: Runner 纯出站 WebSocket](/zh-cn/docs/adr/0004-outbound-only-runner-websocket/)

## 背景

Cairn 当前支持局域网、Tailnet、SSH 隧道与 443 WSS Noise_NK 盲中继（`packages/shared/src/e2ee-relay/` 与 `infra/workers/relay-worker/`）。对于桌面流式传输与终端控制，直连 UDP 打洞可显著降低延迟并节省中继带宽；但在企业防火墙阻断 UDP、对称 NAT 或跨境 ISP 限速场景下，必须保证亚秒级自动回退至 443 WSS 端到端加密中继。

## 决策

1. **选定 `iroh`（MIT/Apache-2.0 Rust QUIC P2P + 内置中继）**，优于 WebRTC ICE/STUN/TURN-443，避免自研 NAT 穿透协议栈。
2. **通过 `packages/shared/src/e2ee-relay/p2p-fallback.ts` 将 `iroh` 与现有 443 WSS Noise_NK 中继结合**，并在 `TRANSPORT_PRIORITY_ORDER` 中将 `p2p_udp` 排在 `ssh` 与 `relay` 之前。
3. **遇到 `udp_blocked` 或 `symmetric` NAT 画像时直接短路走 443 WSS 中继**，并将直连打洞超时预算严格限制在 1 秒以内（`DEFAULT_P2P_FALLBACK_BUDGET_MS = 650`、`MAX_SUBSECOND_FALLBACK_MS = 950`）。

## 备选方案对比

| 维度 | `iroh`（Rust QUIC P2P + HTTP/443 中继） | WebRTC ICE/STUN/TURN-443（`libwebrtc` / `webrtc-rs`） |
|---|---|---|
| Rust / `apps/nsh` / Daemon 集成 | 纯 Rust 依赖，原生 QUIC 多路复用与 ALPN，贴合 `apps/nsh` Rust 宿主 | 需引入 SDP 信令、DTLS/SRTP/SCTP 栈及独立 TURN 运维 |
| NAT 穿透率 | 全锥型/受限锥型 NAT 直连率约 85-92% | 直连率相近，对称 NAT / UDP 阻断同样需回退 TURN-443 |
| 二进制体积增量 | 约 3-5 MB（strip 后） | `libwebrtc` 约 15-30 MB，`webrtc-rs` 约 6-9 MB |
| 中国大陆连通性 | 可在港/新/日轻量自建 HTTP/443 中继并复用 Cairn 443 WSS 盲中继，亚秒回退规避 UDP QoS 卡顿 | 有状态 TURN-443 媒体中继运维与带宽成本更高 |
| **结论** | **采纳** | 放弃 |

## 验证

- `pnpm --filter @cairn/shared exec vitest run test/p2p-fallback.test.ts` 与 `test/e2ee-relay.test.ts`。
