# 执行环境能力协议与当前实现

## Hub readiness 与连接存活

Hub 只在认证、协议版本、设备角色和能力摘要均通过校验后接受 `ready`。对 `typed` 设备，Hub 会返回 `readyAccepted`；Windows Agent 仅在收到匹配的设备 ID 和协议版本后报告 online。相同 `deviceId` 已有在线连接时，Hub 拒绝新连接。

Hub 每 15 秒向活动 WebSocket peer 发送空 Ping。Peer 对 Ping 自动返回 Pong；若下一轮心跳前仍未收到 Pong，Hub 会强制关闭该半开连接，由 close 处理移除 peer 并释放设备 ID。正常 close 会立即清理；网络半开时通常在约 15–30 秒内检测。心跳清理无响应连接，不会替换仍正常响应的旧 Agent。

端侧 daemon 在 `ready` 事件中上报 `environment` 摘要。摘要使用 `schemaVersion: 1`，包含不可变 `snapshotId`、`sha256-*` 指纹、健康状态、更新时间、过期时间和能力列表。每项能力包含 `provider`、`id`、`version`、健康状态、operation ID 和输入输出类别。

能力列表只允许 provider、稳定的能力 ID、版本、操作 ID、输入输出类别和粗粒度状态，不包含 token、私钥、环境变量值、用户目录或完整 MCP 参数。摘要上限为 16 KiB；超限或字段不符合约束时，Hub 不接受该能力声明。

能力健康原因只能使用小写诊断代码（如 `desktop-session-locked`），不能上报自由文本。daemon 会把探针异常、路径和凭据式文本替换成通用代码；Hub 也会拒绝不符合格式的摘要或 manifest，避免把 provider 文本当作 Worker 指令。

Hub 将已验证的摘要保存为 `CapabilitySnapshot`，并通过 `listDevices`、`listCapabilities` 和 `capabilitySnapshot` 提供安全投影。Worker 请求详细 manifest 时需同时提供 `snapshotId`、`provider` 和 `capability`；Hub 核对声明、有效期和返回 manifest 的 provider/ID/version/status/operations，再把单项 manifest 返回给 Worker。能力摘要可以在设备连接期间更新，每次更新都会产生新的快照版本；运行中的调用仍绑定创建时的快照和授权 revision。能力发现不会自动授予执行权限。

## Shell 目标设备路由

Superagent Router 在接受请求并创建 Ticket 时，按请求意图从 `listDevices` 返回的在线设备中选择 Shell 目标，并将设备 ID 绑定到 Ticket 的 Worker Session。Worker 运行时在每次 `ctx.shell` 调用中设置 `dshEnv.DSH_EXECUTION_DEVICE_ID`。目标必须有已认证连接、协议就绪状态、`hostRole: "shell"`，以及 `mode: "bubblewrap"` 且 `available: true` 的沙箱报告。能力清单中的设备条目不是授权凭据；Hub 仍以实际承载 RPC 的认证 peer 身份进行授权和审计。

只有一台合格 Shell 设备时，Hub 兼容无目标的旧调用并使用该设备。多台合格设备时缺少目标、目标 ID 格式无效、目标离线或不合格，都会在启动命令前拒绝；Hub 不会按连接顺序选择，也不会回退到另一设备。`DSH_EXECUTION_DEVICE_ID` 仅是云端路由元数据，构造远端子进程环境时会剔除 `DSH_*` 字段。

现有 `shellExec`、`workspaceExec` 和 Ticket workspace 隔离继续沿用原路径。typed capability invocation 以 `invocationId`、`taskId`、`stepId`、可选 `projectId`、`provider`、`capability`/`capabilityVersion`、`operation`/`operationVersion`、`snapshotId`、`authorization`、`expiresAt`、`limits`、`idempotencyKey` 和结构化 JSON/reference 输入为边界，不把任意 Bash 或原始 MCP method 暴露给 Router。

当前 Hub 和 daemon 已支持具名 operation 的异步运行、进度、终态、取消、task/project grant、用户审批、审计和有限的内存幂等缓存。Hub 在分发前检查 grant；daemon 执行前再核对当前 snapshot、manifest 版本、operation 注册和资源限制。Shell 不是 generic capability operation，仍通过 `ctx.shell` 执行。

当前代码包括 Linux Shell daemon、Windows typed Agent 和 Electron 管理端、剪映 MCP stdio adapter、Android 前台收件箱与 UnifiedPush connector，以及 Hub 的 artifact 存储、注册 API 和 Web Push sender。这些组件是独立部署单元：更新 Hub 插件不会更新 Windows 或 Android 客户端。剪映真实草稿预览、Windows 目标机验收、Android flavor 构建/真机通知以及完整端到端交付仍待验收；对应任务保持未勾选，详见 [`openspec/changes/add-windows-android-execution-hosts/tasks.md`](../openspec/changes/add-windows-android-execution-hosts/tasks.md)。
