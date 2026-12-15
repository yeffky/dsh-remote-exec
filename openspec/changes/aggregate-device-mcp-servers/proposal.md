# Proposal

## Why

当前 Windows Agent 会把本地 MCP Server 映射成静态 typed capability 和 operation。每增加一个 MCP 都可能需要新增映射，工具目录与输入 schema 也容易在 MCP 更新后漂移，云端因此无法像连接标准 MCP Server 一样发现和使用多个本机工具。通过设备 Agent 聚合多个本地 MCP，并经已认证设备连接转发标准 MCP 请求，可以减少逐个编写云端适配器的成本，同时让工具继续在持有真实素材、应用和工作区的设备上运行。

## What Changes

- 增加设备侧 MCP 聚合能力，允许配置和管理多个本机 MCP Server，并把启用且获准暴露的工具汇总为单一设备级 MCP 工具目录。
- 扩展设备与云端之间的协议，使云端能经现有出站认证连接执行 MCP 初始化、工具发现和工具调用，不要求设备开放公网入站端口。
- 工具调用保留来源 MCP 标识和稳定命名空间，避免多 Server 的工具重名，并在设备侧转发到对应 Server。
- 云端按需发现工具目录，执行调用前继续检查设备授权、工具暴露策略、输入大小、超时和审计要求。
- 为每个 MCP Server 配置独立启动参数、工作目录、启用状态和工具暴露范围。Provider 本地路径和凭据不进入云端工具目录或调用参数。
- 现有固定 capability/operation 适配器继续兼容，逐步允许通用 MCP 聚合替代仅用于转发 MCP 工具的静态映射。
- 本变更不实现 Windows 通用 Shell，也不开放任意命令执行；Shell、workspace 沙箱及其权限模型保持独立。

## Capabilities

### New Capabilities

- `device-mcp-aggregation`: 在执行设备上管理多个本地 MCP Server，并经认证设备连接聚合、发现和转发受控的 MCP 工具。

### Modified Capabilities

- `execution-policy`: 将设备级 MCP Server 与工具暴露范围纳入既有授权、审批和审计要求。

## Impact

- 设备端涉及 `src/daemon/windows-agent.ts`、`src/daemon/mcp-stdio.ts`、`src/daemon/mcp-gateway.ts`、Provider 配置与运行状态，以及 `CapabilityRegistry` 的发现和调用生命周期。
- 共享协议与云端 Hub 涉及 `src/shared/protocol.ts`、`src/cloud/hub.ts`、`src/cloud/plugin-hub.ts` 和 Worker 可用的工具目录/调用接口。
- 授权和审计需复用设备身份、现有授权 revision 与调用审计，并扩展到具体 MCP Server、工具名及 schema 指纹。
- 桌面端配置需要支持多个 Server 的增删改、启停、允许暴露工具和工作目录设置。Server 配置和凭据只保存在设备本地。
- 需覆盖 MCP Server 启停、工具重名、schema 变化、超时、取消、设备断连、授权撤销和恶意/越界输出等测试。
