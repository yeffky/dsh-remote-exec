# Proposal

## Why

剪映素材读取和预览草稿创建目前各自触发逐次人工审批，后台 Worker 因此要求用户换到允许剪映操作的会话重新发起任务。为指定剪映设备配置精确的稳定授权后，后续任务可以直接完成这两项操作。

## What Changes

- 增加设备级 typed operation 授权；每条 grant 绑定一个已认证设备、provider、capability，以及明确列出的 operation ID/version。多台设备分别配置 grant，不使用平台通配。
- 为 `assets.list@1` 和 `draft.create-preview@1` 提供无逐次人工审批的授权方式，可跨 task 和 session 复用。
- 未列出的操作、版本变化、过期或撤销的授权继续走现有审批/拒绝策略；匹配的更严格授权继续生效。
- 让未启用 UnifiedPush 的云端环境不因缺少可选 `web-push` 依赖而无法加载 Hub。
- 同步授权配置 schema 和 Superagent Worker 验收说明。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `execution-policy`：增加绑定设备并按 operation ID/version 精确限定的稳定 typed operation 授权。

## Impact

影响 `src/cloud/execution-policy.ts`、`src/cloud/plugin-hub.ts`、`src/cloud/unifiedpush.ts`、授权文档和 Superagent Worker 集成说明。无需修改 Superagent 核心、设备协议或剪映执行端；生产设备 ID 列表和具体授权文档由部署配置提供。
