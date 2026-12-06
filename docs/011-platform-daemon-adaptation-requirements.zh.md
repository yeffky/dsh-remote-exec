# 多平台执行 daemon 适配需求

## 摘要

本需求把当前面向 Linux/WSL 的 `dsh-remote-exec` daemon 扩展为多平台执行设备体系。统一的是设备身份、协议 v5、能力快照、授权、审计和 typed invocation；进程启动、桌面会话、沙箱、后台存活与文件交付由各平台 adapter 实现。

适配目标不是让同一个 Shell daemon 在所有平台都以同样方式运行。Linux/WSL 继续提供现有 Bash 工作区；Windows 以当前登录用户会话中的 MCP/桌面 provider 为主；Android 作为受系统后台限制的移动交付设备；macOS 保留用户级 daemon 接入；iOS 暂不实现常驻执行 daemon。

## 1. 当前基础与缺口

当前 daemon 通过设备专属凭据主动连接 Hub，协议 v5 已定义能力摘要、manifest、授权上下文和 typed invocation。Hub 已能保存能力 snapshot、按需读取 manifest，并将一次调用路由回报告该 snapshot 的连接。

当前执行路径仍是 Linux/WSL 取向：Shell 请求固定用 `bash -lc`，默认隔离依赖 Bubblewrap；Bubblewrap 探测明确拒绝非 Linux 平台。`sandbox-mode off` 不能作为多平台 Shell 的产品适配方案，因为 Hub 只选择报告 Bubblewrap 可用的 Shell peer。现有 daemon 只注册只读 `environment.info/system.describe` 示例 provider，不会自动发现 MCP server，也没有 Windows、macOS 或手机应用生命周期管理。

因此需要把“协议可连接”“能力可调用”和“Shell 可执行”作为不同状态呈现。Hub 不得仅依据 `platform` 字段推断设备拥有 Bash、PowerShell、桌面控制、MCP 或文件交付能力。

## 2. 目标与非目标

### 目标

- 保留一个云端 Hub 与同一套版本化能力协议，不修改 Superagent Router/Worker 源码。
- 为不同 OS 提供独立的宿主启动器、凭据储存、进程管理与系统能力探针。
- 仅注册本机明确启用且已验证的 provider；能力健康变化发布新 snapshot。
- 桌面、文件、网络、设备控制等操作使用 typed operation 和本机限制，不把任意命令或原始 MCP method 暴露给云端。
- 设备离线、桌面锁定、权限撤销、App 被系统停止时明确报告 unavailable/blocked，并让调用失败关闭。
- 支持安装、更新、卸载、服务状态查询、日志查看和版本回滚。

### 非目标

- 不让 Windows/macOS 设备伪装成 Linux Shell 主机。
- 不把手机作为任意 Shell、远程终端或编译执行环境。
- 不要求 Android/iOS 进程在后台永久存活或保持永久 WebSocket。
- 不通过能力声明授予桌面、相册、文件系统、网络或硬件权限。
- 不在本需求中实现 Artifact Store、飞书消息模板或 Superagent 路由策略。
- 不把 iOS 纳入第一期实施范围。

## 3. 统一架构要求

### 3.1 共享协议核心与平台宿主分开

每个实现 SHALL 复用 `dsh-remote-exec/protocol` 和相同的设备认证、snapshot、grant、invocation、progress、result、cancel 语义。平台宿主负责 OS 生命周期及本地资源；provider adapter 把已注册的本地操作映射到稳定 capability/operation ID。

每个连接至少报告：`deviceId`、`platform`、daemon/App 版本、协议版本、当前连接状态、sandbox/权限摘要、能力 snapshot 和健康状态。设备身份、进程存活和 capability 健康是分开的字段，不能以“WebSocket 在线”表示所有操作 ready。

### 3.2 能力按类型公开

能力分为以下产品类别：

| 类别 | 例子 | 执行要求 |
| --- | --- | --- |
| Shell | `shell.bash.workspace` | 仅 Linux/WSL 当前实现；要求 Bubblewrap 与工作区隔离 |
| 桌面/MCP | `desktop.interactive`、`media.edit.jianying` | 用户交互会话、MCP server 健康、桌面权限与本地确认 |
| 本地文件 | `artifact.register`、`artifact.preview` | 明确的工作区根、路径重解析、符号链接/重解析点防逃逸 |
| 移动交付 | `artifact.receive`、`image.preview` | App 在线或系统允许的后台任务、校验摘要、私有存储和回执 |
| 硬件 | 具体设备 capability | 本地驱动/连接探针、设备访问授权和操作级副作用声明 |

平台只有在能力注册、无副作用健康探针和安全策略都通过后，才能把 operation 标成 `ready`。缺少依赖时应报告稳定诊断代码，如 `desktop-session-locked`、`mcp-server-unavailable` 或 `permission-not-granted`，不得上传自由文本日志、窗口标题或本机路径。

### 3.3 连接与重启

- 端侧主动通过 TLS WebSocket 连接 Hub；不得要求执行设备开放公网入站端口。
- 重连使用有抖动的指数退避，并限制同一设备 ID 的活动连接数为一。
- daemon 重启后发布新的 snapshot ID；不得恢复旧的授权决策或未完成进程状态。
- Hub 或设备连接中断时，运行中调用以失败/取消终态收敛，不自动切到另一台设备，不对可能有副作用的调用自动重试。
- 设备只在平台运行时允许的生命周期内保持在线；设备状态应显示“离线/可唤醒/需要用户启动”，不能假报 ready。

### 3.4 凭据与更新

- 设备凭据按设备独立签发、可撤销、轮换；模型、manifest、命令行和普通日志不得包含长期密钥。
- Windows 使用当前用户保护存储或受 ACL 保护的凭据文件；macOS 使用 Keychain/系统服务授权；Android 使用 Android Keystore。具体实现需在各平台验收。
- 安装器不得通过启动参数或环境变量长期传递秘密；日志只能记录凭据引用和错误类别。
- 更新需验证包签名/来源、停止旧版本、保留最小配置并支持回滚。升级协议不兼容时设备应明确离线或 Shell-only，不得静默降级为 typed provider。

## 4. 平台适配要求

### 4.1 Linux 与 WSL

Linux/WSL 作为当前基线继续支持 Bash + Bubblewrap。daemon 由 systemd 管理，默认在系统/发行版启动后拉起并自动重启；WSL 发行版本身是否已启动由 Windows 启动任务负责，两个生命周期需要分别报告。`systemd` 服务必须使用专用非 root 用户、明确的 `work-root`、最小环境变量和受控日志。

WSL 安装流程应验证 `/etc/wsl.conf` 启用 systemd、unit 已 enable、daemon ready 心跳出现；Windows 计划任务只负责启动指定发行版，不替代 `dsh-remote-exec.service` 的重启与日志管理。[Microsoft：在 WSL 中使用 systemd](https://learn.microsoft.com/en-us/windows/wsl/systemd/)、[Microsoft：高级 WSL 配置](https://learn.microsoft.com/en-us/windows/wsl/wsl-config)、[systemd：服务 unit 安装与重启配置](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html)

### 4.2 Windows 桌面与 MCP

Windows 适配 SHALL 以**当前交互登录用户会话中的用户级 agent**为默认宿主。安装时注册用户登录触发的计划任务；要求桌面交互的 MCP/剪映 operation 只在该用户会话存在且桌面可用时报告 ready。锁屏、注销、远程会话切换或 MCP server 退出时，相关 capability 变为 `blocked`/`unavailable`。

不应把剪映 UI automation 放入 LocalSystem Windows Service。Windows 服务运行在隔离的 Session 0，不能可靠地访问用户交互桌面。若未来确有需要开机即运行的无界面功能，可增加单独的 Windows Service，通过受 ACL 保护的本机 IPC 与每用户 agent 通信；IPC 必须绑定用户 SID 和会话，服务不得代替用户会话直接操作桌面。[Microsoft：服务隔离与 Session 0](https://learn.microsoft.com/en-us/windows/win32/services/service-changes-for-windows-vista)、[Microsoft：交互式服务限制](https://learn.microsoft.com/en-us/windows/win32/services/interactive-services)、[Microsoft：用户登录时启动计划任务](https://learn.microsoft.com/en-us/windows/win32/taskschd/starting-an-executable-when-a-user-logs-on)

Windows 第一阶段 SHALL：

- 使用原生 Windows Node.js 运行时和 Windows 路径规则，不复用 Linux 的 Bubblewrap 假设。
- 不声明当前 Bash Shell provider；若要提供 PowerShell，必须另定义明确的 capability、安全策略和 API，不能把任意 PowerShell 脚本包装成通用 typed operation。
- 由 adapter 内部维护允许调用的 MCP server/tool 映射；云端只看到稳定 operation ID，不看到原始 MCP method、服务器环境变量或完整本机 schema。
- 监控当前用户会话、MCP 进程与版本；未知 method、版本漂移和桌面锁定均在启动 MCP 调用前失败关闭。
- 对文件操作使用工作区 ACL、规范化路径和 reparse-point 检查；对进程树使用 Windows 原生进程生命周期管理，不假设 POSIX 信号语义。
- 对剪映等高副作用桌面动作声明 `sideEffects`，按 operation 规则执行云端审批与需要时的本地确认。

### 4.3 macOS 用户设备

macOS 适配优先采用用户级 LaunchAgent，由 Service Management/`launchd` 在用户登录后管理；需要 GUI、辅助功能或屏幕录制权限的 provider 只能运行在用户会话，并在权限撤销时报告 blocked。需要登录前运行的系统级 LaunchDaemon 只能承担无 UI、与用户数据隔离的工作，不能直接替代桌面 agent。

本期不把 macOS Shell 纳入验收。未来若支持 Shell，必须先确定 macOS 的 OS 级隔离实现、工作区和网络策略，再单独声明 capability；不能将 Bubblewrap 的 Linux sandbox 状态映射为 macOS 已安全。安装/启停状态应可通过系统设置和 `SMAppService` 检查。[Apple：Service Management](https://developer.apple.com/documentation/servicemanagement/)、[Apple：SMAppService](https://developer.apple.com/documentation/servicemanagement/smappservice)、[Apple：XPC 生命周期管理](https://developer.apple.com/documentation/xpc)

### 4.4 Android 手机 App

Android App SHALL 作为移动交付与本地确认设备，而非长期运行的通用 daemon。默认由 Hub 持久化已授权待办，并通过推送服务提醒用户；用户打开 App 后，App 主动连接 Hub、重新校验授权并领取任务。后台不要求持续 WebSocket，也不在推送回调中直接执行 invocation。

- 推送是最佳努力唤醒提醒；推送提交或送达不能表示设备 online、任务已领取或 artifact 已送达。推送失败或用户未打开 App 时，未过期任务留在 Hub 队列。
- App 登记的 push installation token 与设备 credential 分开管理。Hub 的推送 payload 只包含不透明任务引用/深链接和通知类型，不包含命令、完整参数、长期凭据或文件内容。
- 在有 Google Play 服务的设备上可选择 FCM；面向中国大陆设备可评估华为、荣耀、小米、OPPO、vivo 厂商通道或聚合推送 provider。选型要核实目标设备、配额、隐私披露、成本以及应用商店分发要求；不得假设侧载 APK 可使用所有离线厂商通道。
- 用户打开 App 后，App 拉取待办并按 `taskId` 幂等领取，重新检查 device binding、grant、授权 revision、capability snapshot、有效期和取消状态。R1 交付可以按授权规则自动开始；R2/R3 操作仍须本地确认。
- 长时间可见传输使用 Foreground Service 并显示持续通知；短任务和状态同步使用系统允许的工作机制。用户强制停止、系统限制后台启动或进程被回收时，应显示离线/挂起，并保留有效待办。
- 大文件接收需要短期下载授权、大小/MIME/有效期校验、临时文件、SHA-256 校验、原子落盘和失败清理；只有收到 App 的最终回执后，服务端才能报告已接收。
- APK 安装、打开外部 App、读取照片等操作必须由 Android 系统 UI 与用户现场确认；云端审批不能代替设备上的确认。
- 不提供 Shell、任意文件浏览或静默安装能力；敏感权限按需请求并可撤销。

Android 8.0 起对后台服务施加限制；Android 12 起后台启动 Foreground Service 受限；Android 14 起需声明合适的 Foreground Service 类型。Android 官方建议使用 FCM 支持空闲态的用户可见通知，而不是每个 App 自行维持常驻连接。因此产品不能把 Android App 描述成“永远在线 daemon”。[Android：后台执行限制](https://developer.android.com/about/versions/oreo/background)、[Android：Doze 与 FCM](https://developer.android.com/training/monitoring-device-state/doze-standby)、[Android：Foreground Service 概览](https://developer.android.com/develop/background-work/services/fgs)、[Android：后台启动限制](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start)、[Android：Foreground Service 类型](https://developer.android.com/develop/background-work/services/fgs/service-types)

### 4.5 iOS 预留

iOS 暂不实现常驻 WebSocket daemon 或通用任务执行器。后续若实现，只能依赖系统调度的 Background Tasks、后台 URLSession 或推送唤醒来完成有限交付；任务可能延迟执行，不能承诺持续在线。任何需要即时在线、通用进程执行或任意后台网络的能力不得在 iOS 设备上声明 ready。[Apple：后台任务策略](https://developer.apple.com/documentation/backgroundtasks/choosing-background-strategies-for-your-app)、[Apple：后台文件下载](https://developer.apple.com/documentation/foundation/downloading-files-in-the-background)

## 5. 配置与设备目录

设备目录 SHALL 至少区分：

| 字段 | 含义 |
| --- | --- |
| `deviceId` / `displayName` | 稳定身份与用户可读名称 |
| `platform` / `hostVersion` | OS、daemon/App 版本 |
| `protocolVersion` | Hub 与设备的 wire compatibility |
| `connectionState` | online、offline、starting、suspended |
| `sessionState` | 不适用、用户未登录、桌面锁定、用户会话可交互 |
| `sandboxState` | 当前平台隔离器状态；不能把不同 OS 的实现互相等价 |
| `snapshotId` / `digest` / `expiresAt` | 能力快照身份、内容摘要和过期时间 |
| `capabilities[]` | 稳定 capability、版本、健康、operation ID 与授权要求 |
| `lastErrorCode` | 无路径/秘密值的稳定诊断代码 |

Shell grant 与 typed capability grant 继续分开。generic grant 以 device + project/task + provider + capability 限定；平台适配器不得根据设备在线或能力上报自动创建 grant。

## 6. 共享验收要求

所有平台实现都必须通过：

1. 协议 conformance：ready、snapshot 更新、manifest 召回、typed 调用、进度、取消、超时、断连及协议不兼容。
2. 授权回归：无 grant、过期/revoked grant、版本变化、用户拒绝、本地确认拒绝均不触发 provider 副作用。
3. 数据安全：令牌、绝对路径、环境变量值、原始 MCP schema/参数不进入能力摘要、审计日志或模型可见错误。
4. 生命周期：启动、崩溃重启、注销/锁屏、休眠/唤醒、断网/恢复、升级和回滚有可验证状态。
5. 幂等/恢复：设备掉线时失败关闭；仅按 operation 声明重试安全性；App 交付以内容摘要和最终回执确认。
6. 平台验收：对应 OS CI 构建、真实登录用户会话、真实权限状态和至少一台真实设备测试。模拟 fixture 不能代替桌面或手机真实验收。

任何 capability 只有在其目标平台验收通过后才可标记 `ready`。其他平台应继续显示 unsupported/unavailable，不得静默回退到云端 Shell 或其他设备。

## 7. 实施阶段

Windows 和 Android 的具体落地设计分别见[Windows daemon 适配设计方案](012-windows-daemon-adaptation-design.zh.md)和[Android daemon 适配设计方案](013-android-daemon-adaptation-design.zh.md)。

### 阶段 A：平台能力基线

- 将当前协议核心与 Linux Shell host 明确分层。
- 补齐 `hostVersion`、连接状态、session state 和 adapter 版本的设备投影。
- 写协议 conformance suite 与 provider lifecycle 测试夹具。
- 保持当前 Linux/WSL Shell 路径和 Bubblewrap 限制不变。

### 阶段 B：Windows 用户会话 daemon

- 新建 Windows 版连接宿主和登录启动器，复用设备认证与协议 v5。
- 先接入只读 Windows 环境 provider，再接本地 MCP bridge。
- 接入桌面交互健康探测与剪映 provider；原始 MCP method 只存在于本地适配层。
- Windows Shell provider 若有需求，另立 spec 与隔离方案，不与此阶段捆绑。

### 阶段 C：Android 交付 App

- 按已有[手机执行设备与交付 App 需求](005-mobile-execution-app-requirements.zh.md)实现设备注册、持久待办、推送提醒、用户打开 App 后领取、artifact 接收/校验、预览、状态回执和本地确认。
- 使用系统允许的推送与后台机制，不承诺 App 永久在线；推送 provider 按首批目标机型和 APK 分发方式选定。
- 以 APK 接收和图片预览两个端到端场景验收。

### 阶段 D：macOS 支持与 iOS 决策

- 如有具体 macOS provider 需求，新增 LaunchAgent host 与 TCC 权限测试。
- iOS 仅在确认推送、后台传输及系统调度能满足产品体验后立项；默认继续不支持常驻连接。

## 8. 未决决策

- Windows 只先支持当前登录用户的桌面 agent，还是同时构建 session 0 无界面 service + per-user agent 双进程方案。
- Windows provider 通过本机 MCP stdio、HTTP loopback 还是具名管道连接；选择前需盘点剪映 MCP server 的部署与认证方式。
- Android 首批推送 provider、目标厂商覆盖范围和应用分发渠道；需通过目标真机验证离线推送与点击深链。
- 是否需要 macOS；若要支持，应先给出明确工具/能力，不应为了平台数量实现空 daemon。
- 设备状态、能力摘要和 Worker provider contract 是否需新协议版本；若现有 v5 不够，升级必须保持显式兼容策略。

## 9. 调研来源与依据

调研日期：2026-11-24。平台生命周期结论基于官方文档；架构与验收要求结合当前 `dsh-remote-exec` 协议及已有手机/能力需求文档推导。

- Linux/WSL： [Microsoft WSL systemd](https://learn.microsoft.com/en-us/windows/wsl/systemd/)、[systemd service](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html)
- Windows： [Session 0 隔离](https://learn.microsoft.com/en-us/windows/win32/services/service-changes-for-windows-vista)、[交互式服务限制](https://learn.microsoft.com/en-us/windows/win32/services/interactive-services)、[Task Scheduler 登录触发器](https://learn.microsoft.com/en-us/windows/win32/taskschd/starting-an-executable-when-a-user-logs-on)
- macOS： [Service Management](https://developer.apple.com/documentation/servicemanagement/)、[SMAppService](https://developer.apple.com/documentation/servicemanagement/smappservice)、[XPC](https://developer.apple.com/documentation/xpc)
- Android： [后台执行限制](https://developer.android.com/about/versions/oreo/background)、[Foreground Service](https://developer.android.com/develop/background-work/services/fgs)、[后台启动限制](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start)、[服务类型](https://developer.android.com/develop/background-work/services/fgs/service-types)
- Android Push： [Doze 与 FCM](https://developer.android.com/training/monitoring-device-state/doze-standby)、[小米推送](https://dev.mi.com/xiaomihyperos/documentation/detail?pId=1533)、[个推多厂商通道](https://docs.getui.com/getui/start/advance/?id=doc-title-0)、[个推厂商推送条件](https://docs.getui.com/getui/scene/pushCondition/)
- iOS： [后台任务策略](https://developer.apple.com/documentation/backgroundtasks/choosing-background-strategies-for-your-app)、[后台下载](https://developer.apple.com/documentation/foundation/downloading-files-in-the-background)
- 本仓库背景： [架构说明](001-architecture.md)、[手机执行设备与交付需求](005-mobile-execution-app-requirements.zh.md)、[能力上报方案](009-superagent-environment-capability-reporting.zh.md)、[能力协议当前实现](010-capability-protocol.zh.md)
