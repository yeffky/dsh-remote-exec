# Spec Delta

## Purpose

通过当前 Windows 登录用户可视化配置和管理 typed execution host，使本机操作方能够确认哪些本机能力已登记、哪些连接真实可用，并保留 Hub 远程授权及本机权限边界。

## ADDED Requirements

### Requirement: 桌面端状态来自真实观测

Windows Agent Desktop SHALL 显示来自本机 Agent 和连接探测的配置与运行状态，并 SHALL 区分未配置、已停止、连接中、在线、断开、阻塞、不可用、错误、未知和状态过期。示例值或未执行的探测 SHALL NOT 被显示为已连接、已授权或运行成功。

#### Scenario: 首次打开且尚未配置

- **WHEN** 操作方首次打开桌面端且不存在有效的本机配置
- **THEN** 页面显示未配置和首次配置入口
- **AND** 不显示示例设备或 Hub 为真实在线状态

#### Scenario: Agent 连接 Hub

- **WHEN** 本机 Agent 已完成认证连接并收到有效 Hub ready 状态
- **THEN** 页面显示 Agent 在线和连接设备身份
- **AND** 显示最近状态时间
- **AND** 不展示 token、MCP 环境变量值或本机绝对路径给远端 Hub

#### Scenario: Agent 断连或 Hub 状态过期

- **WHEN** Agent 断开、重连中或最近状态超过当前新鲜度
- **THEN** 页面显示相应状态和最近观测时间
- **AND** 不把上次在线状态继续显示成当前在线

#### Scenario: 重新检查状态

- **WHEN** 操作方请求重新检查
- **THEN** 桌面端执行实际可用的本机/连接检查并报告结果
- **AND** 对无法检查的通道显示未知或不支持，不以静态配置推断在线

### Requirement: Renderer 只能调用受限本机控制 API

Electron SHALL 仅通过 preload 暴露的窄化、类型化 API 允许 Renderer 读取状态或请求明确的本机操作。Renderer SHALL NOT 直接使用 Node.js、文件系统、shell、任意 IPC channel 或通用进程执行；主进程 SHALL 对每个 Renderer 输入进行校验，并只返回满足最小需要的 DTO。

#### Scenario: Renderer 请求保存配置

- **WHEN** Renderer 提交 Agent 配置草稿
- **THEN** 主进程校验每个字段和允许范围后才写入
- **AND** Renderer 无法指定任意目标文件路径或绕过 schema 校验

#### Scenario: Renderer 尝试读取本机秘密或执行任意命令

- **WHEN** Renderer 请求原始 Hub token、任意文件、任意命令或未声明 IPC 操作
- **THEN** 主进程拒绝该请求
- **AND** 不启动进程或返回秘密内容

#### Scenario: Renderer 收到受限状态

- **WHEN** 主进程返回 Agent 或 provider 状态
- **THEN** 只返回页面所需的稳定 ID、状态、能力摘要和脱敏原因
- **AND** 不返回 token、完整 provider 环境变量值或原始 MCP 消息

### Requirement: Hub token 使用当前用户保护的秘密存储

桌面端 SHALL 使用 Windows 当前用户可访问的安全秘密存储保护 Agent token，并 SHALL 只在主进程中解密。秘密 SHALL NOT 出现在 Renderer、进程参数、普通日志、诊断导出或 Hub capability manifest。秘密存储不可用时 SHALL NOT 静默改用明文持久化。

#### Scenario: token 被保存

- **WHEN** 操作方输入有效 token 并选择保存
- **THEN** token 以当前 Windows 用户保护形式持久化
- **AND** UI 仅显示掩码，后续读取配置时不返回原值

#### Scenario: 需要修改 token

- **WHEN** 操作方打开配置但不输入新 token 后保存其他字段
- **THEN** 已保存 token 保持不变
- **AND** 空字段不覆盖或清除已保存的 token

#### Scenario: 安全存储不可用

- **WHEN** 当前环境不能提供 Windows 用户保护的秘密存储
- **THEN** 桌面端拒绝持久化 token
- **AND** 可以提供本次运行期间的内存输入
- **AND** 禁用依赖持久秘密的登录自动启动并告知原因

#### Scenario: 日志或诊断包含敏感值

- **WHEN** Agent 错误、provider 环境或用户输入中包含 token 或其他秘密
- **THEN** 日志和诊断数据不得包含该原值
- **AND** 脱敏失败时不生成可分享的诊断导出

### Requirement: 旧配置导入保留 CLI 兼容

桌面端 SHALL 支持将现有命令行 Agent 配置安全导入桌面端加密存储，并 SHALL 保留迁移源文件及 CLI 启动方式。桌面端 SHALL NOT 在导入时清除或改写 CLI 的明文配置；若用户之后要退役 CLI 配置，必须提供独立、明确且可恢复的操作。

#### Scenario: 导入旧 token

- **WHEN** 操作方确认导入有效的旧 Windows Agent JSON 配置
- **THEN** 桌面端校验配置并将 token 加密复制到桌面端设置
- **AND** CLI 配置文件保持原样，UI 明确报告这是副本导入

#### Scenario: 导入中途失败

- **WHEN** 加密写入或重读校验失败
- **THEN** 旧配置保持完整且桌面端设置保留原值
- **AND** 桌面端不得报告迁移成功

#### Scenario: 用户仍使用 CLI Agent

- **WHEN** Electron 未安装或未运行而操作方使用现有命令行 Agent
- **THEN** 现有 JSON 配置、CLI 启动和 Hub 协议仍可继续工作
- **AND** Electron 不要求先卸载 CLI 路径

### Requirement: 配置更改先保存并明确应用

桌面端 SHALL 区分尚未保存的编辑草稿、已保存配置和当前运行配置。影响 Agent、Provider 或 SSH tunnel 的更改 SHALL 在验证后由操作方明确应用；应用失败时 SHALL 保留草稿及先前运行状态。

#### Scenario: 保存有效配置草稿

- **WHEN** 操作方保存有效配置但尚未选择应用
- **THEN** 页面显示配置已保存、当前运行配置未改变
- **AND** 页面指出应用该配置将触发的 Agent 重启或 tunnel 重连

#### Scenario: 应用配置成功

- **WHEN** 操作方确认应用已保存配置且 Agent/tunnel 重启成功
- **THEN** 页面更新当前运行配置和相应状态
- **AND** 只有真实连接或健康探测成功后才显示在线

#### Scenario: 应用配置失败

- **WHEN** 操作方确认应用但 Agent/tunnel 启动失败
- **THEN** 页面保留编辑草稿和已保存值
- **AND** 继续显示旧的运行状态及新配置失败原因
- **AND** 不声称新配置已生效

### Requirement: Agent 生命周期由当前登录用户控制

桌面端 SHALL 提供启动、停止、重启和连接状态订阅，并 SHALL 将 Agent 运行在当前交互登录用户会话中。桌面端 SHALL NOT 将桌面能力所需的 Agent 注册为 Session 0 Windows Service。配置更改只有在校验并应用成功后才能作为运行配置显示。

#### Scenario: 启动有效配置

- **WHEN** 操作方启动一个有效且无设备身份冲突的 Agent 配置
- **THEN** Agent 在当前用户会话内连接配置的 Hub
- **AND** UI 依据 ready/断连事件更新状态

#### Scenario: 设备身份已被另一实例占用

- **WHEN** 检测到 CLI/计划任务或另一桌面实例正使用相同 device ID
- **THEN** 桌面端拒绝启动第二个实例或停止自身启动请求
- **AND** 说明冲突实例并提供安全恢复指引
- **AND** 不与 Hub 争用相同稳定身份

#### Scenario: Agent 配置应用失败

- **WHEN** 新配置保存成功但 Agent 重启或连接失败
- **THEN** UI 保留用户草稿和旧运行状态，并分别显示配置已保存与运行失败
- **AND** 不显示新配置已经在线

#### Scenario: 登录会话不可交互

- **WHEN** 用户注销、锁屏或当前桌面不可交互
- **THEN** 依赖桌面的 operation 显示 blocked/unavailable 及原因
- **AND** 不要求交互桌面的 Agent 以 Windows Service 方式运行

### Requirement: capability 状态和 Hub authorization 明确分层

桌面端 SHALL 展示本机 capability/provider 的配置、启停、健康状态、operation 要求和本地确认要求。桌面端 SHALL 说明 Hub 负责设备、task/project、capability 和授权 revision 检查；本机 capability 已发现或启用 SHALL NOT 被表述为 Hub grant 已授权。

#### Scenario: 查看本机 capability

- **WHEN** 操作方查看 capability 清单
- **THEN** 每项显示稳定 provider/capability/operation ID、版本、当前健康状态及阻塞原因
- **AND** 显示该 operation 是否要求本机交互或本地确认

#### Scenario: capability 已发现但无 Hub grant

- **WHEN** 本机 capability 已登记但 Hub 未提供当前授权信息
- **THEN** 页面说明“已发现不等于已获远端授权”
- **AND** 不推断或创建 Hub grant

#### Scenario: 操作方禁用 capability

- **WHEN** 操作方禁用本机 operation/provider 并应用配置
- **THEN** operation 不再由 Agent 发布或调用
- **AND** 页面只有在新配置生效后才显示为已禁用

### Requirement: MCP provider 必须经过本地探测和显式审核映射

桌面端 SHALL 允许配置本机 MCP server 来源并进行有界探测，且 SHALL NOT 自动把发现的 tool 发布为 Hub capability。只有审核并显式映射到稳定 operation ID、记录版本/schema 指纹并通过输入输出校验的工具才能启用。

#### Scenario: 添加 MCP provider

- **WHEN** 操作方录入可执行文件、参数、工作目录和环境变量并请求探测
- **THEN** 主进程校验配置后仅在本机启动候选 provider
- **AND** UI 报告发现工具、schema 指纹和探测状态
- **AND** 不把原始 schema、环境变量值或本机路径上传 Hub

#### Scenario: tool 尚未审核或映射

- **WHEN** provider 发现未审核或未映射的 MCP tool
- **THEN** 该 tool 保持禁用且不出现在 capability manifest
- **AND** 页面提供来源审核和映射入口

#### Scenario: schema 或 provider 版本漂移

- **WHEN** 已登记 tool 缺失或其 schema/provider 版本与已审核记录不一致
- **THEN** 仅受影响的 operation 被标记为 blocked/unavailable 并停止发布
- **AND** 恢复前要求本机操作方复核并保存新的映射

#### Scenario: 单个 provider 健康检查失败

- **WHEN** 某 MCP provider 无响应或退出
- **THEN** 其 capability 显示 unavailable 和脱敏原因
- **AND** 其他独立 provider 保持其原有状态

### Requirement: SSH 隧道仅在 loopback 开放且通道状态独立

可选 SSH 转发 SHALL 使用当前用户已配置的 OpenSSH 身份和 host-key 验证，不收集 SSH 密码。桌面端 SHALL 将 Agent 通道和 Web 面板通道分别展示和检测，且本地监听地址 SHALL 固定为 `127.0.0.1`。

#### Scenario: 启动 Agent 隧道

- **WHEN** 操作方启用 Hub Agent SSH 转发
- **THEN** 桌面端建立到配置目标的 SSH 转发并让 Agent 仅连接本机回环端口
- **AND** 该本地端口不接受来自 LAN/WAN 的连接

#### Scenario: 单独转发 Web 面板

- **WHEN** 操作方单独配置远程 Web 面板转发
- **THEN** 本地面板端口单独检查并显示状态
- **AND** Agent 通道在线不得使面板自动显示为在线

#### Scenario: 打开面板

- **WHEN** 本机面板端口健康检查成功
- **THEN** UI 可打开对应的本机回环 URL
- **AND** 检查失败、未转发或状态未知时不声称面板可访问

#### Scenario: SSH host key 未验证或隧道退出

- **WHEN** OpenSSH 报告未知/变化的 host key，或隧道进程退出
- **THEN** 桌面端不绕过 host-key 检查，显示失败和恢复说明
- **AND** 只清理该桌面端创建的 SSH 进程

#### Scenario: 非回环绑定请求

- **WHEN** 配置或 IPC 请求要求将本地端口绑定到 `127.0.0.1` 以外地址
- **THEN** 主进程拒绝该请求
- **AND** 不创建该监听 socket

### Requirement: 登录启动和托盘尊重交互会话

桌面端 SHALL 支持当前用户登录后自动启动、关闭窗口时驻留托盘以及从托盘恢复或显式退出。启动项状态 SHALL 来自 Windows 系统实际设置和操作结果。

#### Scenario: 当前用户登录自动启动

- **WHEN** 操作方启用登录启动并随后登录当前 Windows 用户
- **THEN** 桌面端在当前交互用户会话启动
- **AND** 不创建 Session 0 Windows Service

#### Scenario: 关闭窗口且启用托盘驻留

- **WHEN** 操作方关闭主窗口且启用了驻留托盘
- **THEN** 窗口隐藏且 Agent/隧道保持运行
- **AND** 托盘菜单提供重新打开与显式退出

#### Scenario: 显式退出应用

- **WHEN** 操作方选择显式退出
- **THEN** 应用停止自己管理的 Agent 和 SSH tunnel
- **AND** 不终止其他应用或用户启动的 SSH/Agent 进程

### Requirement: 本机诊断可操作且敏感信息脱敏

桌面端 SHALL 显示 Agent、Hub、隧道、provider 的最近事件和可执行诊断结果。日志与诊断导出 SHALL 排除 token、秘密环境变量值、原始 MCP payload 和非必要的本机敏感路径，并 SHALL 保留本地文件 ACL。

#### Scenario: 查看连接与 Provider 故障

- **WHEN** Agent 或某 provider 报错
- **THEN** 诊断页显示事件时间、来源、状态和脱敏原因
- **AND** 页面允许查看本机日志位置或重试适用检查

#### Scenario: 复制诊断信息

- **WHEN** 操作方请求复制/导出诊断摘要
- **THEN** 桌面端预览将导出的字段并在生成前脱敏
- **AND** 输出不含 token、完整环境变量值或原始 MCP 内容

#### Scenario: 诊断脱敏无法确认

- **WHEN** 诊断数据不能确认已排除秘密
- **THEN** 桌面端拒绝生成可分享的导出
- **AND** 本机日志仍按受保护存储策略保留

### Requirement: UI 行为通过本机控制契约验收

Renderer 的用户可见行为 SHALL 能通过类型化本机控制契约被独立驱动。测试 SHALL 验证可观察行为和安全效果，不应依赖 Renderer 组件内部状态或 IPC channel 名。真实 Agent/Hub 协议 SHALL 由现有 integration harness 验证。

#### Scenario: 模拟在线和离线状态

- **WHEN** fake 本机控制器依次报告在线、断开和过期状态
- **THEN** UI 正确呈现状态、最近观测时间和可用操作
- **AND** 测试不要求真实远程 Hub

#### Scenario: 模拟配置保存失败

- **WHEN** fake 控制器拒绝保存或返回校验错误
- **THEN** UI 保留未保存草稿并显示可恢复错误
- **AND** 不显示配置已生效

#### Scenario: 验证真实协议行为

- **WHEN** Windows Agent integration harness 连接测试 Hub 并应用有效 provider 配置
- **THEN** 测试验证认证 readiness、能力快照、provider 隔离及断连恢复
- **AND** Renderer fake 测试不替代这些真实协议断言
