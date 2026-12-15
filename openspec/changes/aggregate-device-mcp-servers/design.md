# Design

## Context

Windows Agent 当前以协议 v5 的 `typed` 角色连接 Hub。本地 MCP Server 通过 stdio 客户端运行，`mcp-gateway.ts` 将配置好的 MCP 工具映射为静态 operation，再由 capability snapshot、manifest 与 invocation 流程暴露给云端。Shell 角色则依赖独立的 Shell RPC 和执行沙箱。本变更复用设备身份、Hub 出站 WebSocket 与 Worker 集成，但不扩大 Shell 权限。

## Goals / Non-Goals

**Goals:**

- 在一台设备上配置并运行多个独立 MCP stdio Server，并提供单一云端工具入口。
- 让云端按需获取实时工具目录并调用 MCP 工具，避免为每个 Server 编写静态 operation 映射。
- 通过 Server 与工具级本地允许清单、云端授权、限额和审计形成双侧权限约束。
- 保留现有 capability/operation 接口，支持当前剪映 Provider 逐步迁移。

**Non-Goals:**

- 本阶段不提供 Windows PowerShell Shell，也不改变 `ctx.shell`、Shell 设备路由或 workspace 沙箱。
- 不代理 MCP resources、prompts、sampling 或 roots。本阶段只覆盖 `tools/list` 与 `tools/call`。
- 不支持设备开放公网监听端口，也不由云端动态下发 MCP Server 启动命令、环境变量或本地路径。
- 首期仅支持仓库已有的本机 stdio transport。其他 MCP transport 后续可通过相同聚合接口增加。

## Decisions

### 设备聚合端维护 MCP 会话

Windows Agent 按本地配置分别启动和维护 MCP stdio client。新建设备级聚合器持有 `serverId -> client` 的映射，并在每次发现请求时汇总各可用 Server 的工具目录。单个 Server 的崩溃或超时只影响该 Server 的工具，不阻断其他 Server。

选择设备侧会话管理，是因为 MCP 进程、本机凭据、剪映、素材和 workspace 都位于 Windows 设备。云端只获得经允许暴露的工具描述、schema 和调用结果。云端运行 Shell 命令启动 MCP 子进程会把进程生命周期、stdio 会话和凭据管理分散到 Worker，也无法可靠复用已运行的桌面会话。

### 经现有出站 WebSocket 代理 MCP Tools 请求

新增设备协议请求用于获取工具目录、执行工具调用和取消可取消调用。云端 Hub 将这些请求转为 Worker 可消费的 MCP client facade。设备主动连接 Hub，因此无需公网入站端口。握手增加可选 feature 标志，例如 `mcp-tools-v1`。Hub 只对声明该 feature 的设备提供 MCP 能力。协议 v5 旧设备继续连接并使用现有 typed/Shell 路径，但不接收 MCP 请求。

不在云端直接连接 Windows 设备或本地 MCP Server。这样保留现有 NAT 友好连接、设备认证和断连清理，并使云端调用可使用同一个精确设备身份。

### 工具目录采用来源命名空间

本地配置的稳定 `serverId` 与 MCP 原始工具名组成云端工具名，例如 `jianying__assets_list`。聚合器同时维护精确映射，调用时不得只按原始工具名回退查找。工具目录条目绑定设备、Server、原始工具名和输入 schema 指纹。schema 变化使旧目录条目失效，云端刷新后才能调用。

Server ID 必须是稳定、非敏感的配置标识。工具名称和描述由 MCP Server 提供，视为不可信数据，需限制长度、字段数和总目录大小，并在进入 Worker 提示上下文前剔除控制字符及本机绝对路径。目录只包含工具，不透传 Server 启动配置、凭据、环境变量值或内部路径。

### 云端授权与设备本地允许清单取交集

设备配置按 Server 维护工具暴露允许清单、进程命令、工作目录和资源根。云端增加 MCP grant，至少按设备、Server、工具以及 task 或 project 范围匹配。云端授权通过后，设备仍须验证本地 Server 正在启用、工具仍在允许清单中、当前 schema 指纹匹配，并再次校验参数。

策略存储与现有 `environmentGrants` 分开，避免把动态 MCP 工具伪装成稳定 capability/operation。调用授权缺失或策略为 `ask` 时，云端复用现有审批 seam；批准只绑定精确设备、Server、工具、任务/项目和授权 revision。拒绝、过期或授权撤销均在设备收到工具调用前生效。

### DSH Worker 通过 MCP client facade 使用远端工具

Hub 增加按设备查询工具目录与按设备调用工具的服务接口。现有 Ticket 级 `workerExecutionTools` 扩展点增加 MCP 兼容的 tools/list 与 tools/call 入口，使模型可发现并调用本机工具。已有 `environment.invoke` 仍服务于稳定 typed capability，不再承担动态 MCP 工具发现。

每次调用目标由 Worker 路由上下文明确指定。多台设备同时在线时，Worker 必须依据已有设备选择结果选择唯一设备；缺少选择或目标离线时返回可诊断错误，不静默切换设备。

### 调用和输出采用双侧限额

云端与设备共同限制 schema、参数、结果字节数、并发数和超时。Agent 为每次远端调用分配关联 ID，将取消仅发送给原设备和原 MCP 会话。设备断连后调用失败，不自动重放，因为 MCP 工具可能有副作用。审计记录 Server、工具、目标设备、调用 ID、授权结论和终态。参数与 MCP 原始输出不写入普通日志，只有经既有安全规则脱敏后的受限摘要可记录。

MCP 工具结果可包含标准 JSON 内容块。超出上限的图像、音频或文本结果按受限结果处理，不把无界二进制数据经 JSON WebSocket 转发。大文件仍需通过受控 artifact/workspace 引用路径处理。

## Risks / Trade-offs

- [MCP Server 描述可能包含提示注入或敏感信息] → 将描述和 schema 当作不可信输入，限制长度，去除控制字符及路径/凭据模式，并对工具目录做大小限制。
- [工具 schema 可在调用间变化] → 目录绑定 schema 指纹，调用前在设备侧复核，不匹配则拒绝并要求重新发现。
- [任意本地 MCP 工具可能有高权限副作用] → 默认不暴露新工具，必须本机显式允许；云端 grant 与本地允许清单同时通过才可调用。
- [MCP stdio Server 可能忽略取消或卡住] → 为进程和调用设置本地超时，取消时终止对应 Server 会话/进程树；重启 Server 后刷新工具目录。
- [跨设备路由错误可能在错误桌面执行操作] → 调用携带精确设备 ID 和目录版本，目标断连时失败关闭，禁止自动重路由。
- [当前 UI Provider 编辑器面向固定配置] → 将多个 MCP Server 呈现为独立配置项，凭据仍使用现有本地加密设置；不在设备状态页展示秘密字段。
- [旧设备与新云端版本并行] → 使用握手 feature 协商，旧协议 v5 客户端继续原行为，新 MCP API 仅对声明支持的设备开放。

## Migration Plan

1. 先部署支持可选 `mcp-tools-v1` feature、MCP grant 和 MCP Hub API 的云端版本。未声明 feature 的设备保持既有行为。
2. 发布 Windows Agent 聚合器与桌面配置，使其可配置多个本机 MCP Server，并通过握手声明 feature。
3. 云端 Worker 通过新 MCP client facade 按需列出并调用设备工具。保持现有静态 capability/operation 路径兼容。
4. 迁移剪映 Provider 到通用 MCP 目录，验证设备授权、schema 变化、审批、审计、取消和断连行为后，再逐个移除仅用于转发 MCP 的静态映射。
5. 回滚时关闭设备 MCP feature 或禁用对应 Server，云端停止提供 MCP facade。现有 typed capability 和 Shell RPC 保持可用，无需切换网络入口。
