# Design

## Context

Windows Agent 当前通过显式 JSON 配置启动，并由当前用户登录计划任务运行。它通过已有 typed protocol 连接 Hub，发布本机 provider 的 capability snapshot，且不提供任意 Shell 或 PowerShell。Electron 桌面端的职责是让用户配置和观察这台本机执行宿主；它不运行远程 Agent loop，不取代 Hub 的授权判定。

目标用户需要配置连接凭据、本地 MCP 程序和 operation 映射，并能判断登录会话、Agent、Hub、隧道和每个 provider 的实际状态。原型中的端口、device ID、grant、时间和绿色状态都是示例，产品状态必须来自真实本机/连接探测或显式标为未知。

## Goals / Non-Goals

**Goals:**

- 在 Renderer 中提供可视化的 Agent、连接、能力、Provider、启动和诊断管理。
- 将所有本机权限操作限制在 Electron 主进程的窄化控制 API 内。
- 安全保存 token，防止其出现在 Renderer、命令行、日志、普通诊断导出和远端 capability manifest。
- 保留 Windows Agent 的 typed-only 模型、Hub 授权检查和 provider 故障隔离。
- 为连接中断、保存失败、配置迁移失败和状态过期给出明确且可恢复的 UI 状态。
- 支持仅绑定 loopback 的可选 SSH 隧道，不要求服务器开放公网入站端口。
- 通过一个可替换的本机控制 API 测试 UI 用户可见行为，并复用既有 Hub/Agent 集成 seam 测真实协议。

**Non-Goals:**

- 重写 Hub、Router、Worker、任务接单或飞书/ GitHub 集成。
- 在 Renderer 或 Agent 中增加任意 Shell、PowerShell、通用文件系统或通用进程调用入口。
- 在 Electron 中新增或修改 Hub 侧设备/项目 grant；只说明远端授权由 Hub 管理，并显示本地 operation 的确认要求。
- 向公网或局域网暴露 17777、3082 或其他管理端口。
- 将依赖交互桌面的 Agent 改为 Session 0 Windows Service。
- 在本变更中实现 Android、剪映新 operation、Superagent UI 或自动更新服务端。

## Decisions

### 1. Electron 主进程拥有本机控制面

Electron main process 持有配置和秘密存储、Agent 生命周期、MCP provider 检查、登录启动、日志读取和 SSH 隧道管理。Renderer 只能通过 preload 暴露的一组按 schema 校验的操作获取脱敏 DTO 和发出明确用户操作。Renderer 不启用 Node integration，不访问文件系统、shell、任意网络 socket 或任意 IPC channel。主进程对来自 UI 的每个值重复校验。

**测试 seam：** 把主进程提供给 Renderer 的操作收敛为单一类型化本机控制契约（暂称 `LocalAgentControl`）。Renderer 测试以 fake 实现该公开契约，覆盖状态呈现、配置保存、启停、provider 探测/审核、SSH 状态和错误恢复。实际文件存储、Windows 登录启动、OpenSSH 和 Agent lifecycle 通过窄依赖适配器验证。协议/重连/快照与授权行为复用现有 Agent/Hub integration harness，不重复模拟协议实现。

该 seam 测的是用户可见行为而不是组件内部状态。安全测试从 Renderer 可达 API 验证没有任意命令/路径调用能力、token 不可读、未审核工具不能被发布。

### 2. Agent 在交互用户会话运行，不部署为 Windows Service

桌面应用启动后在主进程管理当前会话的 Windows Agent；Agent 继续复用现有配置验证、WebSocket Hub 协议、capability registry 和 provider adapter。登录自动启动由当前用户登录启动项实现。自动启动可无窗口启动并进入托盘。没有交互桌面时，桌面相关 operation 必须显示 blocked/unavailable；不把这一限制隐藏为整体 Hub 在线。

如果应用和传统命令行/计划任务 Agent 使用同一 device ID，桌面端不得启动第二个实例。检测到已有实例时应说明冲突并提供安全恢复选择，不能在 Hub 侧发生重复身份竞争。

### 3. Hub secret 由当前 Windows 用户保护

桌面端把非敏感连接/provider 设置与 Hub token 分开持久化。Hub token 使用 Electron `safeStorage` 所依赖的 Windows DPAPI 用户保护能力加密保存，只能由 main process 解密并在需要时组装内存中的 Agent 配置。token 不传入 Renderer 的读取接口，不出现在进程参数、日志、错误提示、导出文件或 capability 数据中。

若当前 Windows 环境无法使用受保护的秘密存储，应用不得回退为明文持久化；可以允许仅当前运行周期使用内存输入的 token，但必须禁用“记住 token”和无人值守登录启动，并清楚说明退出后需要重新输入。

保留现有命令行 JSON 配置读取。首次导入旧配置时，在校验后将秘密加密复制到桌面配置，并用原子写入更新桌面配置；不改写或删除 CLI 源文件，以免影响现有 CLI/计划任务。任一步骤失败都保留原 CLI 配置和桌面端先前设置，不得造成 token 丢失或声称导入成功。若以后提供 CLI 退役操作，应作为独立、明确且可恢复的流程。

### 4. 配置更改通过校验和明确应用生效

Renderer 的编辑值先作为草稿保存；页面区分“已保存配置”和“当前运行配置”。保存前校验 endpoint 协议/device ID/token 长度/provider 路径和隧道端口。运行中涉及 Agent 配置、Provider operation 或隧道目标的更改必须显示重启/重连影响，并由用户应用；不在表单保存时隐式覆盖正在运行状态。应用失败时保留用户草稿，并继续显示旧运行状态。

禁止 Agent 未连接时回退到本机执行、另一个 device ID 或未声明的 shell。离线和配置错误均显示原始失败类别的脱敏说明，不得把未验证状态显示为在线。

### 5. SSH 转发是可选、与 Hub 和面板分别观测的本机连接

Electron 可使用系统 OpenSSH `ssh.exe` 和当前用户现有密钥/Host alias 建立隧道；不询问或保存 SSH 密码，不跳过系统 host-key 验证。Hub Agent 通道与 Web 面板 3082 通道是两个独立配置和状态。每个本地监听地址必须固定为 `127.0.0.1`，不允许 UI 输入改变绑定地址；目标主机和远程端口须显式配置。

隧道断开时显示断开/重连和最近原因；Agent 连接与 Web 面板健康分别验证。只有本机 3082 端口的面板检查成功后才显示“打开面板”操作。Web 面板可离线而 Agent 通道在线，反之亦然。停止应用或用户选择断开后必须停止由该应用启动的 SSH 进程，不终止用户另外启动的 ssh.exe。

### 6. MCP Provider 必须先检查、再审核、再映射、最后启用

添加向导分离来源、探测、审核、固定 operation 映射和试运行。Provider executable、参数、工作目录、环境变量值只在本机可见；远端 manifest 只包含登记的 operation 描述和 capability metadata。界面显示 MCP 公布的 tool/schema 指纹以及本地审核记录，但一次成功的 `tools/list` 不能被标成安全审核通过。

新发现的 tool 默认不暴露。用户显式映射 operation ID、MCP tool 名、输入/输出 schema 和 provider 版本后才能保存为候选。schema、工具名或 provider 版本漂移时，受影响的 operation 自动关闭/撤下并要求复核；单一 provider 不健康不撤下其他独立 provider。UI 显示探测进程与执行 Agent 生命周期不同，避免一次性探测被误解为长期启用。

### 7. 本地 capability 状态与 Hub authorization 分层

Electron 展示本机 provider/operation 是否已配置、已启用、可用、blocked、不可用及原因，并展示是否需要本地用户确认。它不把本机启用开关称为“授权”，也不提供编辑 Hub `environmentGrants` 的虚假控件。UI 明确告知：远程调用仍须满足 Hub 对稳定设备 ID、task/project、capability、operation 和当前授权 revision 的检查；发现 capability 不代表已授权调用。

当前没有正式 Hub grant 管理 API 时，远端授权只能显示说明/未验证状态，引导操作者到现有 Hub/Client 授权入口。不得根据本地状态推断 Hub grant 内容。

### 8. 启动项、托盘与实例恢复

用户可以设置当前 Windows 用户登录后启动、启动后隐藏到托盘以及关闭窗口时继续运行。登录启动只服务于当前用户交互会话。显式退出应用停止其管理的 Agent 和 SSH 子进程；若关闭窗口时已配置驻留托盘，关闭窗口不停止它们。应用显示启动项设置操作的实际系统结果及失败原因。

桌面端与已有 Scheduled Task/命令行 Agent 的互斥关系必须被检测和可恢复。默认不删除既有 task 或 JSON。迁移/卸载必须先停止由当前桌面端拥有的资源；不得删除其他 Agent 实例或用户的 SSH 进程。

### 9. 诊断仅展示安全且来源明确的数据

诊断页显示本机 Agent 状态、Hub 通道、隧道状态、provider 健康、最后更新时间和脱敏错误；日志按本机用户 ACL 保存在本机，且 UI 能标记来自本机日志还是远端拒绝/结果。token、密钥、完整环境变量值、原始 MCP payload 以及未经脱敏的秘密样式路径不得进入云端数据或可分享诊断包。用户复制/导出诊断时预览内容并排除秘密字段。

“重新检查”触发真实的本地状态采样/连接检查；没有可执行检查时显示“不支持/未知”，不以静态原型数据冒充探测结果。状态时间过期时保留上次观测并明确标注采样时间和 stale 状态。

### 10. 现有命令行 Agent 保持兼容

保留 JSON 配置、当前登录计划任务脚本和 `windows-agent` CLI 路径。Electron app 只管理明确归属于自身的实例；若用户继续使用 CLI/计划任务，应能查看冲突，不要求必须安装 Electron。Electron 打包或升级失败不应破坏现存 CLI Agent 配置和 Hub 协议兼容性。

## Risks / Trade-offs

- [Electron 主进程被 Renderer 内容影响] → 禁用 nodeIntegration、启用 contextIsolation/sandbox、CSP 和窄化 preload API，并对每个 IPC 请求二次校验。
- [DPAPI/safeStorage 在当前机器不可用] → 不以明文降级；只允许一次性内存 token，关闭持久化登录启动并告知操作方。
- [旧命令行 Agent 与桌面 Agent 使用同一设备身份并行] → 进程互斥和冲突诊断；不向 Hub 同时注册两个相同 identity。
- [MCP server 工具/schema 变化] → 固定 operation mapping 和 schema/version fingerprint；漂移时关闭受影响 capability，不能自动接受新 tool。
- [SSH 转发意外暴露到 LAN/WAN] → 固定 loopback bind，不向 UI 开放 bind address；验证监听地址并在测试中拒绝非回环绑定。
- [SSH/Hub/Web 面板部分故障被折叠成在线] → 分别维护 Agent、SSH Agent 通道和 Web 面板状态及时间戳。
- [状态日志泄露 token、provider env 或路径] → main process 统一脱敏，诊断导出预览并按允许字段生成。
- [登录启动在 Session 0 缺少桌面] → 只注册当前用户登录启动；交互 operation 在锁屏/注销时标记 blocked/unavailable。
- [Electron 运行时与当前 package/Node 版本不兼容] → 增加 Windows packaged smoke 和现有 CLI regression 矩阵，明确 Node/Electron 支持版本后再发布。

## Migration Plan

1. 新增独立桌面 app 与 fakeable 本机控制契约；先实现只读总览和配置读取，不改 Hub 或远端协议。
2. 实现 DPAPI/safeStorage token persistence、旧配置导入、原子保存和主进程中的配置校验；覆盖密钥迁移失败与回滚。
3. 将现有 `startWindowsAgent` 接入桌面生命周期，实现设备身份互斥、真实连接/断开状态和 capability/provider snapshot 展示。
4. 增加 MCP Provider 的探测、审核状态、固定 mapping、schema drift 禁用和本机试运行，再实现 operation 启停和配置应用。
5. 增加登录启动、托盘和实例冲突恢复；与现有 CLI Scheduled Task 并行/迁移策略验收。
6. 增加可选 Agent SSH 通道与单独的 Web 面板 tunnel；验证回环监听、host key 及应用停止时只清理自有 ssh 进程。
7. 增加脱敏日志、诊断预览、Hub 授权分层说明、可访问布局和真实 stale/error 状态。
8. 使用 fake `LocalAgentControl` 跑 UI behavior suite；复用 Windows Agent/Hub 集成 harness 验证真实协议和远端能力；最后在 Windows packaged app 验证登录、锁屏、网络中断、迁移、安装和卸载。

## Open Questions

- Windows Electron 打包格式、签名证书和应用更新渠道应在首个可发布版本前决定；不影响本 spec 的本地控制 API、安全边界和现有 CLI 保持兼容。
- Hub grant 管理 API 尚未在此仓库确认；如果未来将其加入 Electron，应独立定义远程 API、鉴权、revision 冲突和撤销场景，不能复用本机 capability 开关语义。
