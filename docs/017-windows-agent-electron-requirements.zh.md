# Windows Agent Electron 桌面端需求分析

## 1. 背景与目标

Windows Agent 已经是一个运行在当前登录用户会话内的 typed execution host：它连接远程 Hub，登记本机 provider，并只接受已声明、已授权的 operation。现有运维入口主要是 JSON 配置、命令行启动和登录计划任务；用户需要直接编辑文件才能修改端点、设备身份和 MCP provider，连接状态、授权边界和故障原因也不够直观。

目标是为现有 Windows Agent 提供 Electron 桌面管理界面，让用户可视化配置本机能力、查看连接与 provider 健康、管理登录启动，并明确知道哪些状态来自真实运行、哪些配置只在本机生效。Electron 是 Windows Agent 的本地控制面，不替代远程 Superagent、Hub、Hub 授权或现有 Linux Shell daemon。

## 2. 原型对应的需求

原型由六个区域构成：

1. **总览**：展示本机 Agent、当前用户会话、设备身份、Hub/隧道连线、本机登记能力和 Provider 概况。
2. **本地能力**：展示内置能力与 MCP Provider 暴露的固定 typed operation，并允许启用、停用或查看不可用原因。
3. **MCP Providers**：添加本地 MCP 程序，查看工具和 schema，审核来源与副作用，再将获准工具显式映射为稳定 operation。
4. **启动与连接**：设置用户登录后启动与托盘行为，查看 Agent 通道和可选 Web 面板端口转发状态。
5. **授权边界**：区分本地操作确认与 Hub 远程授权，清楚展示能力调用需要的批准条件。
6. **运行记录**：查看连接、provider 健康、启动失败和调用终态等经过脱敏的事件。

原型中的设备名、端点、能力开关、SSH 状态、授权行和时间戳是示例数据。产品必须读取本机 Agent 或明确标为未配置、离线、未知；不得把占位数据显示成真实的在线、已授权或运行成功状态。原型中的 `127.0.0.1:17777`（Agent 通道）和 `127.0.0.1:3082`（Web 面板）均是预期回环地址示例，尚不代表本机已经建立转发。

## 3. 代码库现状与约束

- Windows Agent 现由 `startWindowsAgent(config)` 启动，配置读取和校验由 `readWindowsAgentConfig(path)` 执行；Agent 具备 Hub 重连、能力快照刷新、调用分派和本地日志。
- 当前 Agent 配置含 Hub endpoint、device ID、token、刷新周期、日志路径及 provider 列表。provider 包含 MCP 可执行文件、参数、工作目录、环境变量、交互桌面要求和显式 operation/tool 映射。
- 当前 `install-windows-agent.ps1` 用当前用户的交互式登录计划任务启动 Node Agent，并用 ACL 保护 JSON 配置；这适用于当前用户会话，不能改成无法访问交互桌面的 Session 0 Windows Service。
- Agent 会拒绝非 loopback 的明文 `ws://` endpoint；云端连接应使用 WSS，或通过仅绑定 loopback 的可信 SSH 隧道连接。
- Hub 授权与本机 capability/provider 配置是两层策略。Electron 可以管理本机 provider 和本地操作确认；除非使用已存在且正式支持的 Hub 管理接口，否则不得把本机开关伪装成 Hub grant 的创建、撤销或远程授权状态。
- MCP 工具发现不等于授权。未审核的工具不能自动映射或上报；远程调用只能到达本机显式登记的 operation，不能借桌面 UI 增加任意 Shell、PowerShell 或通用进程执行入口。
- 当前仓库没有 Electron app、renderer IPC、配置管理 UI 或 app 级构建/发布流程。现有 daemon、provider 和 Hub 行为应优先复用，不在本需求中另造执行协议。

## 4. 建议的用户流程

### 首次配置

1. 用户启动桌面端，看到本机 Agent 尚未配置或未运行。
2. 填写 Hub endpoint、稳定 device ID 和设备 token；token 输入后只显示掩码。
3. 可选择配置 SSH 连接信息。若启用隧道，Agent 端口与可选 Web 面板端口都只绑定 `127.0.0.1`；SSH 身份使用本机 OpenSSH 和用户配置的密钥/Host alias，不收集服务器密码。
4. 保存前验证 endpoint、设备字段、端口冲突、SSH host-key 和本地文件权限；保存结果须明确成功或具体失败。
5. 用户启动 Agent，页面显示连接状态、最近一次连接错误和最后更新时间。

### 登记本地能力

1. 用户添加 MCP provider 的可执行路径、参数、工作目录和必要环境变量。
2. UI 在本机启动候选程序进行探测，显示工具名、描述、schema 指纹以及审核所需来源、许可证、网络访问与副作用信息。
3. 用户审核后，显式选择工具并映射为稳定 provider/capability/operation ID；记录 schema 指纹和版本。
4. 未审核、未映射或 schema 漂移的工具保持禁用，不进入 Hub capability manifest。
5. 保存后重新探测 provider，并按 provider 单独显示 ready、unavailable、blocked 或 error；单个 provider 故障不应隐藏其他 provider。

### 日常管理

- 用户可查看本地 Agent、Hub 连接、SSH 隧道、交互会话和每个 provider 的当前状态与更新时间。
- 可在当前用户登录时启动 Agent，设置登录自动启动和关闭窗口时留在托盘；注销后交互桌面能力不可用。
- 可停用或移除本地 capability/provider，操作结果要反映到后续 capability snapshot。
- 运行记录提供连接、配置校验、provider 健康和 invocation 结果；token、环境变量值、MCP 原始输出及可导致敏感路径泄露的错误文本不能进入云端摘要或普通日志。
- Web 面板按钮仅在对应 SSH 转发真实可用时打开本机回环 URL；未配置、未转发、转发失败和验证失败状态必须分开表示。

## 5. 功能需求清单

### 配置与安全

- 保存并校验 endpoint、device ID、token、刷新周期、provider 配置、日志策略和可选 SSH 隧道配置。
- token 不可在界面或日志中回显；修改 token 使用写入式凭据输入，不以空值覆盖已保存秘密。
- 配置使用当前 Windows 用户可访问的应用数据目录、原子写入和最小 ACL；秘密优先用 Windows DPAPI/Electron `safeStorage` 加密。Agent 获得 token 时不得把它放入进程命令行、renderer、前端错误、日志或 Hub manifest。
- 旧版 `windows-agent.json` 必须能迁移或继续由命令行 Agent 读取；迁移需备份/失败回滚，并说明迁移后旧配置的权限和生命周期。
- Renderer 不直接访问 Node、文件系统、shell、网络 socket 或任意 IPC；所有写入和操作经由窄化、校验的 main-process API。

### Agent 生命周期与连接

- 支持启动、停止、重启以及应用退出时的明确生命周期策略；同一设备身份不得同时启动多个 Agent。
- 状态来源真实可追溯：未配置、停止、连接中、在线、断开、重连、授权错误、配置错误等不可合并为笼统“失败”。
- 自动登录启动必须运行于当前交互用户会话；安装、升级、卸载和开机启动设置可恢复且能报告操作结果。
- SSH 隧道是可选本机连接方式。若纳入首期，使用已知 SSH 客户端/host key，回环绑定本地端口，限制目标端口和目标主机；禁止密码持久化或面向公网、局域网监听。
- 3082 Web 面板转发是独立于 Agent Hub 通道的可选转发，不得因为 Agent 在线就显示面板可访问。

### 能力与 Provider

- UI 能展示 capability ID、operation ID、版本、输入/输出类型、副作用、是否可取消、是否需要交互桌面或本地确认、健康状态和原因。
- 能力启停是本机配置行为；能力发现不授予远程执行权限，远端仍须由 Hub 对 device、task/project、capability 和 revision 做授权。
- MCP provider 配置支持安全校验和逐项探测。未知 tool 不自动加入；工具参数按登记 schema 校验；schema 或版本漂移关闭对应 operation，待本地复核后恢复。
- 显示本机执行目录、素材根目录等配置时应帮助用户检查范围，但路径不得被当作远程任意路径输入。对外调用仍使用受限引用或 provider operation 参数。
- provider 的添加、测试、启用、停用、移除有明确状态和失败恢复；不得因一个 provider 异常导致 Agent 全部能力退出。

### 登录启动、托盘和诊断

- 支持当前用户登录后自动运行、关闭窗口最小化托盘、从托盘恢复/退出。是否退出时停止 Agent 应明确可配置并给出当前行为。
- 不以 Windows Service 作为需要桌面交互的运行模式；没有交互桌面时相关能力显示 blocked/unavailable，纯后台能力可保持可用。
- 诊断日志可查看、打开所在目录、复制脱敏诊断信息；不显示或导出 token、完整环境变量值、MCP 原始 payload。
- 用户可导出不含秘密的配置摘要供排障；日志保留期限和本机存储位置明确。

## 6. 非功能需求

- Electron Renderer 启用 `contextIsolation`，禁用 `nodeIntegration`，采用 sandbox，并启用严格 CSP；preload 仅提供按 schema 校验的最小 API。
- 所有输入在 main process 再校验，避免把 renderer 校验当作安全边界。应用的 IPC 不提供通用 `exec`、任意文件读写或任意 URL 打开能力。
- 应用更新/卸载不破坏用户 provider 数据、设备身份或已有命令行 Agent；迁移和回滚行为可观察。
- 布局支持 320px 到桌面全宽，长路径和错误消息换行或截断并可访问完整值；键盘导航、标签与状态播报完整。
- 状态页面区分实时状态、最近一次采样和配置目标；失去连接时保留上次状态同时标明过期，不伪造成功状态。

## 7. 范围边界与未决点

### 建议纳入 Electron 首期

- Agent 配置、生命周期、真实状态总览。
- 本机内置 capability 和 MCP Provider 的审核、固定映射、启停与健康显示。
- 用户登录启动、托盘、日志与脱敏诊断。
- SSH 隧道仅绑定回环的配置及健康状态；3082 Web 面板转发作为单独可选通道展示。

### 不属于 Electron 首期

- 重写 Hub、Router、Worker、任务接单/路由或 Superagent 飞书监听逻辑。
- 开放任意 Shell、PowerShell、文件系统或通用子进程到远程。
- 由本机 Electron 直接修改云端授权 grant，除非仓库既有正式 Hub 管理 API 提供了对应语义和鉴权。
- 将本机 Web 面板端口映射到公网或局域网。
- Android App、剪映 provider 新 operation、远端任务 UI 或 Electron 自动更新服务端部署。

### OpenSpec 收敛结果

1. Electron 管理自己创建的可选 SSH tunnel；Agent 通道与 3082 面板通道独立健康检查，监听固定为 loopback。
2. 命令行 Agent 保持兼容。桌面端导入旧 JSON 后把 token 迁入 Windows 用户保护存储；只在加密保存及回读验证成功后才清理旧明文秘密。
3. Electron 管理本机 capability 和 local approval 要求，不创建或编辑 Hub grant；远端授权只作边界说明/状态入口，不从本地能力状态推断。
4. Provider 的显式探测与长期健康检查是不同状态；需要来源/副作用审核、operation 固定映射、版本及 schema 指纹核对后才启用。

## 8. 建议的测试 seam

**首选 seam：Electron 主进程向界面提供的一组受限本机控制操作（暂称 `LocalAgentControl`，是待设计的接口，不是仓库中已有的模块）。** 界面通过它读取/保存配置、订阅连接状态、启动/停止/重启 Agent、探测/审核/启停能力与 Provider、设置登录启动、读取日志及 SSH 隧道状态。UI 行为测试可以用 fake 实现模拟成功、离线、权限拒绝、schema 漂移、保存失败和部分 Provider 故障；不依赖 React/Vue 组件结构，也不需要真实 Hub 才能运行。主进程检查输入并执行本机文件和进程操作，Renderer 不直接访问文件系统、shell 或秘密。

实现侧另用窄的接口注入文件存储、DPAPI secret storage、计划任务/登录启动、`ssh.exe` 和 Agent 生命周期。针对现有 Agent 的互操作，不复制 capability 协议测试，而复用 `startWindowsAgent` 和现有 Hub integration harness 验证配置保存后启动、真实连接/断开、snapshot 更新和 provider 故障隔离。安全测试要从 Renderer 可达面验证：不能读原始 token、不能调用任意命令或路径、不能将未审核 MCP tool 暴露给 Hub、不能将端口绑定到非 loopback。

测试只断言外部行为和安全效果；不能把 IPC channel 名、组件内部 state 或文件布局作为产品验收条件。

**待确认 seam：** 是否接受以 `LocalAgentControl` 作为 UI 行为的唯一高层测试入口，并保留现有 Hub/Agent integration harness 做协议与连接验证？

## 9. 规格整理状态

本分析基于现有 Electron 原型和仓库当前 Windows Agent 实现。第 8 节提出的 `LocalAgentControl` 测试 seam 已由用户确认。对应 OpenSpec change 已将 SSH 隧道归入 Electron 管理范围，并明确 token 加密副本导入、保留 CLI 源配置、Hub 授权分层和 MCP 审核顺序。打包格式/签名/更新渠道以及未来 Hub grant 管理 API 属于实施前或独立后续决策。该需求文档和开发 spec 都不是已实现功能说明。
