---
title: "16. Agent 设置控制面"
description: "基于 CAIRN_API_OPS 单一真源的 Agent 设置控制面：4 个权限分组、3 级风险隔离与 Prompt-Cache 友好的动态运行时上下文。"
---

Agent 设置控制面让 Coordinator 通过同一份带策略标注的注册表（`packages/shared/src/client-api/registry.ts` 中的 `CAIRN_API_OPS`）读取脱敏配置并执行受控切换，同时保持 Prompt 缓存前缀稳定并隔离高危变更。

## 架构流向

```mermaid
flowchart LR
  Owner["主人 (apps/nsh 设置)"] -->|"开关 4 个分组"| Policy["CAIRN_API_OPS + agentPolicy"]
  Coord["Coordinator"] -->|"动态 1 行身份"| Cache["Prompt-Cache 安全上下文"]
  Coord -->|"按需读写"| Gate{"风险与分组闸门"}
  Policy --> Gate
  Gate -->|"low (分组开启)"| Direct["直接执行"]
  Gate -->|"confirm (分组开启)"| Proposal["action-proposals 审批卡"]
  Proposal -->|"主人批准"| Direct
  Gate -->|"forbid 或分组关闭"| Deny["物理移除 + HTTP 403"]
```

## 单一真源注册表（`CAIRN_API_OPS`）

`packages/shared/src/client-api/types.ts` 与 `packages/shared/src/client-api/registry.ts` 中的每条操作同时作为 CLI、UI 和 Coordinator 工具暴露的单一真源。控制面为 `CairnApiOpDef` 增加策略字段：

```ts
agentPolicy: {
  group: 'read-settings' | 'switch-runtime' | 'workspace-ops' | 'confirm-actions';
  risk: 'low' | 'confirm' | 'forbid';
  readOnly?: boolean;
}
```

全枚举契约测试强制要求每条已注册操作显式声明 `agentPolicy`，防止新接口绕过控制面。

## 四个权限分组

| 分组 | 用途 | 默认风险等级 |
| --- | --- | --- |
| `read-settings` | 读取脱敏 Settings 快照、实时额度百分比与备用账号池 | `low`（`readOnly: true`） |
| `switch-runtime` | 可逆的活动模型、账号与运行时切换 | `low` |
| `workspace-ops` | 项目、工作区与任务协同操作 | 按操作设为 `low` 或 `confirm` |
| `confirm-actions` | 需要人工明确确认的状态变更 | `confirm` |

主人可在设置中独立开关每个分组。关闭分组会立即阻止该分组下所有操作的工具注册和服务端调度。

## Prompt-Cache 安全的运行时上下文

易变数据绝不写入受保护的静态提示词模板（`packages/shared/src/prompts/` 与 `apps/server/src/prompts/`）：

1. **动态 1 行身份**：每轮 Coordinator 调用仅在缓存前缀之外注入一行紧凑身份信息（`harness`、`machine`、`activeAccount`）。
2. **按需只读工具**：实时额度百分比、备用账号池和脱敏 Settings 快照仅在调用 `read-settings` 工具时按需读取，避免每轮破坏 Prompt 缓存。

## 三级风险隔离

| 风险等级 | 典型操作 | 工具注册 | 服务端校验 |
| --- | --- | --- | --- |
| `low` | 读取脱敏设置/额度、可逆切换模型或账号 | 分组开启时暴露 | 分组开启时直接执行；关闭返回 `403` |
| `confirm` | 敏感工作区变更、外部副作用 | 分组开启时以审批提案形式暴露 | 走 `apps/server/src/services/actions/action-proposals.ts` 审批卡，经主人批准后执行 |
| `forbid` | 读取明文密钥、删除账号、计费与 extra-usage 变更 | 从 Coordinator 工具注册中物理移除 | 服务端始终返回 HTTP `403` |

## 原生客户端交互兼容

在 `apps/nsh` 设置中新增按分组开关时，完整保留 `ModelsSection`（`apps/nsh/src/components/ModelsSection.tsx`）现有的显式切换与拖拽排序体验。

## 形式化验证与相关文档

- 形式化状态模型：`docs/tla/runtime/SettingsControlPlane.tla`（`ForbidNeverExecutes`、`ConfirmRequiresApproval`、`DisabledGroupBlocksCall`、`ForbidNeverRegistered`）。
- [06. 模型、账号与路由调度](/zh-cn/docs/architecture/06-models-accounts-and-routing/)
- [10. 安全、TLA+ 与运维](/zh-cn/docs/architecture/10-security-verification-and-operations/)
- [12. 协议契约与性能预算](/zh-cn/docs/architecture/12-protocol-contracts-and-schemas/)
- [15. 贡献者与工程指南](/zh-cn/docs/architecture/15-contributor-engineering-guide/)
- [3-Layer Verification Loop](https://github.com/cairn-workspace/cairn/blob/main/docs/ops/verification-3-layer.md)
