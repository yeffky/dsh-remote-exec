# Windows daemon 适配设计方案

## 摘要

Windows daemon 为当前登录用户提供可控的桌面与 MCP 执行能力，并复用 `dsh-remote-exec` 的设备认证、WebSocket、能力快照、授权、审计和 typed invocation。它不是 Linux Shell daemon 的复制版，也不把 Windows 服务直接当作桌面执行器。

第一期目标是让 Windows 执行环境能够安全报告环境信息、发现已登记的 MCP provider，并执行经过授权的结构化 operation。剪映作为第一个桌面 provider；原始 MCP method 只存在于本机 adapter，云端和 Worker 只看到稳定的 capability/operation。

## 1. 适配边界

当前仓库的 Shell daemon 固定调用 `bash -lc`，默认沙箱依赖 Linux Bubblewrap。Windows 版本不声明现有 Shell capability，也不通过 `sandbox-mode off` 绕过 Hub 的沙箱就绪要求。Windows 先作为 typed capability provider 接入，必要时另立 PowerShell 隔离方案。

Windows 版本 SHALL 复用：

- 设备专属 token 和主动出站 TLS WebSocket；
- 协议 v5 的 ready、capabilitiesUpdated、manifest、invoke、progress、result、cancel；
- `CapabilityRegistry` 的 provider/operation 注册和本地硬限制；
- Hub 的 device/project/task grant、审批 revision、审计和 fail-closed 连接语义。

Windows 版本 SHALL 自己实现：

- 用户会话启动与崩溃恢复；
- Windows 路径、ACL、reparse point 和进程树处理；
- 交互式桌面状态和权限探针；
- 本地 MCP server 生命周期与归一化 adapter；
- Windows 安装、升级、卸载和诊断。

## 2. 运行形态

### 2.1 用户会话 Agent

默认运行形态是当前用户登录会话中的 `dsh-remote-exec-agent.exe`。安装器使用 Task Scheduler 的用户登录触发器启动它，并设置失败重启、工作目录、日志目录和最小环境。用户注销时 Agent 断开并把桌面能力标记为 unavailable；重新登录后建立新连接和新 snapshot。

不能把剪映或其他 GUI 自动化放进 LocalSystem Windows Service。现代 Windows 的服务运行在隔离的 Session 0，不能可靠访问用户桌面。若未来需要无界面能力，可另设系统服务，但它只能通过受 ACL 保护的本机 IPC 与用户 Agent 通信，不能直接控制桌面。[Windows Session 0 隔离](https://learn.microsoft.com/en-us/windows/win32/services/service-changes-for-windows-vista)、[Windows 交互式服务限制](https://learn.microsoft.com/en-us/windows/win32/services/interactive-services)、[用户登录启动任务](https://learn.microsoft.com/en-us/windows/win32/taskschd/starting-an-executable-when-a-user-logs-on)

### 2.2 进程与本机组件

```
Windows 用户会话
├── dsh-remote-exec-agent.exe
│   ├── Hub WebSocket client
│   ├── CapabilityRegistry
│   ├── DesktopSessionProbe
│   └── Provider adapters
├── MCP bridge（按 provider 启停）
└── 剪映/浏览器/其他桌面应用
```

Agent 不保存 Superagent Session，不承担 Router/Worker 职责，也不接受来自云端的任意命令字符串。MCP bridge 只允许调用注册表中已绑定的 adapter operation。

## 3. 能力模型

第一期建议注册以下能力：

| capability | operation 示例 | ready 条件 |
| --- | --- | --- |
| `windows.environment` | `system.describe` | Agent 在线、版本有效 |
| `desktop.interactive` | `session.status` | 用户已登录、桌面未锁定、权限探针通过 |
| `media.edit.jianying` | `project.open`、`timeline.export` | 剪映版本匹配、MCP server 健康、项目目录可访问 |
| `artifact.register` | `file.describe` | 文件由显式路径引用且通过工作区检查 |

能力摘要只包含稳定 ID、版本、状态、operation ID、输入输出类别和诊断代码。摘要不得包含窗口标题、用户目录、完整 MCP schema、环境变量值或凭据。详细 manifest 只按 Worker 请求的 capability 返回。

### 3.1 桌面健康状态

`desktop.interactive` 的探针只读取状态，不执行桌面动作。至少检查：

1. 当前进程是否运行在用户会话，而不是 Session 0；
2. 当前用户是否仍登录；
3. 工作站是否锁定；
4. 所需 UI 自动化/屏幕权限是否存在；
5. provider 的 MCP bridge 是否可启动并完成无副作用 health/list 检查。

锁屏、注销、权限撤销、应用退出和版本漂移分别映射为稳定诊断码，例如 `desktop-session-locked`、`desktop-permission-missing`、`mcp-server-unavailable`、`provider-version-mismatch`。

## 4. MCP Adapter

### 4.1 本地发现

Adapter 在本机配置中登记 MCP server 的启动方式、版本约束、传输方式和允许的 method 映射。`tools/list` 或等价发现只在本机 bridge 内执行，结果经过人工配置或代码映射后形成产品 operation。云端不得请求任意 MCP method，也不得把完整工具目录注入 Router。

### 4.2 调用流程

1. Agent 向 Hub 报告 capability snapshot。
2. Worker 按 snapshot 读取一个 manifest。
3. Hub 检查设备、task/project grant、授权 revision、operation 版本和资源上限。
4. Agent 再检查本地桌面状态、MCP 版本、输入大小和本地确认要求。
5. Adapter 将稳定 operation 转换为一个固定的 MCP method 和受控参数。
6. MCP 输出被转换为结构化 JSON 或 artifact reference，并通过 invocation ID 回传。

映射不存在、MCP method 未登记、输入字段不符合 adapter schema、桌面状态不满足或 bridge 启动失败时，必须在 MCP/桌面动作开始前拒绝。

### 4.3 剪映第一期

剪映 provider 只实现明确的媒体 operation，例如导入已登记素材、生成预览、导出指定格式。导出是有副作用且可能长时间运行的 operation，必须声明资源上限、进度、取消能力和 `sideEffects`。项目路径使用 artifact/workspace reference，不接收云端绝对路径。

如果剪映必须在前台运行，Agent 将能力状态报告为 `blocked` 或 `unavailable`，而不是排队后假报成功。导出完成后，provider 只返回受控 artifact 元数据；文件上传和手机交付由后续 artifact provider 负责。

## 5. 安全与权限

- Agent 以普通用户运行，除安装和受控更新外不要求管理员权限。
- token 放在 Windows Credential Manager 或 ACL 仅允许当前用户读取的配置中；不得放进命令行、MCP 参数或普通日志。
- 文件引用必须规范化，拒绝 `..`、符号链接和 reparse point 逃逸；读取范围由 provider 的工作区根决定。
- 进程终止使用 Windows 原生进程树机制，不假设 POSIX signal 语义。
- 网络访问由 MCP provider 自己声明并受本机 allowlist 限制；能力上报不能扩大网络、凭据或文件权限。
- `desktop.interactive`、`timeline.export` 等高影响 operation 可要求云端审批和本地确认；云端批准不能绕过本地 UI 确认。
- provider 输出和错误文本视为不可信输入，统一截断、脱敏并禁止自由提示词文本进入 capability reason。

## 6. 生命周期与状态

| 状态 | 触发 | Hub 行为 |
| --- | --- | --- |
| `starting` | 用户登录、Agent 启动 | 暂不分派能力调用 |
| `online/degraded` | WebSocket 已认证、部分探针通过 | 只分派 ready capability |
| `blocked` | 锁屏、缺少本地确认或桌面权限 | 不分派依赖桌面的新调用 |
| `unavailable` | MCP 退出、版本不匹配、探针失败 | 失败关闭，不静默换设备 |
| `offline` | Agent 退出、用户注销、网络断开 | 进行中调用失败关闭 |

每次安装、更新、注销、锁屏恢复、MCP 版本变化和能力健康变化都应产生新 snapshot。运行中的 invocation 固定原 snapshot 和授权 revision，不因新 snapshot 自动扩大权限。

## 7. 配置建议

```json
{
  "endpoint": "wss://agent.example.com/remote-exec",
  "deviceId": "windows-main",
  "providerConfig": {
    "media.edit.jianying": {
      "enabled": true,
      "mcpTransport": "stdio",
      "serverCommand": "<local installation reference>",
      "serverVersion": "1.x",
      "allowedOperations": ["project.open", "timeline.export"]
    }
  },
  "workRoots": ["<approved workspace>"],
  "logDirectory": "<user local app data>"
}
```

`serverCommand`、路径和凭据字段只能由本机安装配置提供，不能由云端 invocation 动态覆盖。真实配置名称和剪映 MCP 传输方式应在盘点目标 MCP server 后确定。

## 8. 实施阶段

### 阶段 A：连接宿主

- 新增 Windows Agent 进程和用户登录启动器。
- 复用协议 v5、设备 token、CapabilityRegistry 和 Hub 审计。
- 实现 `windows.environment` 与 `desktop.interactive` 只读 provider。
- 完成锁屏、注销、重连、版本不匹配和崩溃恢复测试。

### 阶段 B：MCP bridge

- 实现本机 MCP server 进程管理和固定 operation 映射。
- 加入 health、版本漂移、未登记 method 和超时测试。
- 接入 `media.edit.jianying` 的只读预览 operation。

### 阶段 C：有副作用操作

- 接入导入、编辑、导出等 operation。
- 加入云端审批、桌面本地确认、进度、取消和 artifact reference。
- 在真实登录桌面、锁屏、剪映未启动和版本变化场景验收。

## 9. 验收标准

1. Agent 只在用户会话内提供桌面能力，Session 0 不会被标记为 interactive ready。
2. Hub 可见的是稳定 capability/operation，不可见原始 MCP method、token 和本机绝对路径。
3. 锁屏、注销、MCP 退出和版本漂移会在新调用前阻断 provider。
4. 未授权、过期授权和本地确认拒绝不会启动 MCP 或桌面动作。
5. 同一 invocation 只路由到报告该 snapshot 的 Windows 设备，不会静默切换设备。
6. 长任务支持 progress、cancel、timeout、disconnect 和最终 artifact 状态。
7. 安装、升级、回滚、日志和凭据轮换有可重复的 Windows 测试记录。

## Dev Note

本方案是适配设计，不表示当前仓库已经包含 Windows Agent 或剪映 MCP bridge。实现前需要确定目标 MCP server 的安装方式、传输协议、认证方式和剪映版本矩阵。
