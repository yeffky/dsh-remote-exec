# Design

## Context

See proposal.md - Why. 当前 Hub 对动态 MCP 工具调用 `McpApprovalProvider`，对 typed environment operation 调用 `EnvironmentApprovalProvider`。飞书此前只适配 MCP provider，environment provider 仍通过 `ctx.approval.request` 请求 DSH 会话审批，因此 `assets.inspect` 这类设备操作没有飞书卡片入口。

系统需要把已有的同步审批接口接到一个有用户可见入口的审批协调器。批准结果仍由 Hub 绑定和校验，设备只接收携带有效一次性授权的数据调用。

## Goals / Non-Goals

**Goals:**

- 让飞书成为任务执行期间的一次性审批入口，Superagent 客户端作为待处理状态和审计记录入口。
- 不公开 DSH 管理 API 或 DSH token。
- 保持 Hub 和 Agent 的精确工具/operation、设备、本地 allowlist 和 schema 检查。
- 将“无卡片、审批未送达、超时”和“用户拒绝”区分为不同终态。

**Non-Goals:**

- 不通过审批卡片配置长期授权或修改 `mcpGrants`。
- 不把飞书自由文本回复解析成批准动作。
- 不在卡片中提供工具调用、参数编辑、Shell 或其他管理功能。
- 不要求所有低风险 MCP 调用都弹本地 Windows 确认。

## Decisions

### 使用统一的服务端审批协调器

MCP Hub 调用现有 `McpApprovalProvider` seam 时，适配器创建 `ApprovalRequest` 并等待协调器结果。请求保存 `requestId`、`invocationId`、`deviceId`、`serverId`、`toolName`、`taskId`、可选 `projectId`、`catalogVersion`、`schemaHash`、参数摘要哈希、授权 revision、创建时间、截止时间和状态。原始参数不写入卡片持久化或普通审计日志。

协调器以一次性状态机管理 `pending`、`approved`、`denied`、`expired`、`delivery_failed` 和 `invalidated`。终态不可逆。MCP 工具与 environment operation 都映射到包含精确设备、provider/Server、capability/tool、operation、snapshot/schema、参数摘要和 revision 的单次请求。批准时再次核对 revision 和调用上下文，之后才向 Hub 返回 `allowed-once`。Hub 继续负责创建设备授权信封、执行设备和 operation 校验、以及调用后的审计。

选择协调器而非直接从 MCP Provider 操作 Feishu API，是为了让飞书卡片、管理页、超时、幂等和审计共享同一决策状态。新增审批渠道时不改变 Hub 的 MCP 授权语义。

### 飞书通过现有 WebSocket 长连接提供按钮审批

卡片展示人可识别的设备、Server/Provider、工具/capability/operation、任务和脱敏参数摘要。按钮携带不可预测的 `requestId` 与单次随机 nonce，不携带 DSH token、MCP 凭据或可执行参数。Superagent 通过现有 `lark-cli event consume card.action.trigger --as bot` WebSocket 长连接接收卡片动作，再将其转换为批准/拒绝事件。

事件处理验证事件结构、配置的 bot/app 身份、事件时间、请求有效期和审批者 allowlist。消费器按事件 ID 去重，再更新协调器和卡片。请求 ID、事件 ID 和 nonce 使重复动作幂等，迟到动作不能改变终态。

选择长连接而非公网 HTTPS 回调，是为了避免新增入站端口、域名或 TLS 终止点。长连接只消费 Feishu 卡片动作事件，不接受任意 Agent 或工具请求，管理 API 仍保持 loopback-only。

### Superagent 客户端只展示审批状态

管理视图显示待处理请求、状态、截止时间、操作者和审计时间线。审批决定只通过飞书卡片提交，客户端页面不提供批准或拒绝按钮。

客户端页面沿用 Superagent 现有认证与同源保护。不得为了页面方便公开 DSH 或复用长效 DSH token。

选择只读状态页而非再创建独立的公开审批站点，以复用当前客户端的身份体系并避免新增凭据。飞书是唯一的审批决定入口。

### 授权限定为单次精确调用

批准绑定 Hub 的当前授权 revision、目标设备、Server、工具、task、目录版本、schema 指纹和参数摘要。等待审批期间任一绑定字段改变、工具目录刷新或请求超时，协调器将请求标记失效。Hub 不允许把批准复用到同一任务的第二次调用，也不因目标设备离线自动切换到其他设备。

选择一次性决定而非在卡片内提供“记住此选择”，可避免用户为读取素材元数据时意外创建长期 MCP 授权。长期 grant 继续使用单独的授权管理流程。

### 信息最小化和失败关闭

卡片显示相对路径、工具输入的安全摘要和必要上下文。绝对路径、凭据、环境变量、原始 MCP 输出和大段媒体数据不进入卡片。卡片可提示目标设备和任务标题，但不能包含秘密值。

卡片发送失败、Feishu 回调验证失败、没有有效 Agent、服务重启导致待处理记录不可恢复或用户未在有效期内作出决定时，Hub 不向设备发送该调用。Worker 收到稳定错误码和用户可理解说明。系统不得将上述情况表示为用户拒绝或审批成功。

### 审计写入协调器状态转换

每个状态转换写入受控审计记录，包含 requestId、invocationId、设备、Server、工具、task、操作者、决定、授权 revision 和时间。只记录参数摘要哈希和脱敏摘要，不保存原始 MCP 参数或输出。

选择记录状态转换而非仅记录工具终态，以便区分“用户拒绝”“卡片没送达”“回调丢失”和“授权在等待期间变化”。

## Risks / Trade-offs

- [Feishu 卡片动作长连接中断] → Worker 审批等待使用短 TTL 并失败关闭；消费器重连后不会恢复或重放已过期请求，状态页展示投递与连接故障。
- [卡片可能显示敏感参数或本机路径] → 使用白名单字段与服务端脱敏函数，默认只显示摘要和相对路径，并对卡片序列化结果做敏感字段测试。
- [用户快速双击或卡片被转发] → 决策使用请求 ID、nonce、有效期和 CAS 状态迁移，绑定可审批用户并更新终态卡片。
- [审批等待占用 Worker 调用时间] → 设置短时有效期并允许取消；过期后 fail closed，Worker 可在重新发现和重新请求审批后重试。
- [飞书不可达导致任务阻塞] → 立即返回明确的审批投递失败，客户端状态页展示失败原因，不静默改走另一台设备或自动授权。

## Migration Plan

1. 默认关闭飞书审批动作，部署协调器、状态表和只读管理页，验证已有 MCP 调用仍按原策略失败关闭。
2. 在飞书应用后台启用 `card.action.trigger` 事件并确认 bot 权限，通过现有 WebSocket 长连接先在测试群验证发送、批准、拒绝、重复动作和过期。
3. 将 MCP `McpApprovalProvider` 接入协调器，限定当前 `assets.inspect`、`draft.validate` 调用验证闭环；不创建长期 grant。
4. 通过 Windows Agent 在线状态、MCP 工具目录版本和调用审计验收后，再为其他工具启用同一审批入口。
5. 回滚时关闭卡片和客户端动作入口，保留 Hub 原 fail-closed 审批行为；无需开放 DSH，也不修改设备 MCP allowlist。

## Prototype

可点击交互原型见 [prototype.html](prototype.html)。原型展示飞书卡片的授权信息、一次性批准/拒绝状态，以及认证客户端里的待审批记录和审计详情。它是规划稿，不连接飞书或生产服务。
