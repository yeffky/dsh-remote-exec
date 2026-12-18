# Windows Agent 使用说明

Windows Agent 是运行在当前登录用户会话中的 typed execution host。它使用已有设备专属凭据主动连接 Hub，只暴露本机注册的 typed capability；不会启动 Bash 或向云端提供 PowerShell。

## 构建与注册

在插件仓库构建后，将 `lib/` 和 `scripts/install-windows-agent.ps1` 放到 Windows 主机上。Hub 的 `devices` 配置为 Windows 设备指定 `hostRole: typed`，并为该设备生成独立的 32 字符以上 token。Windows Agent 使用 WSS；仅 loopback 开发地址允许使用 WS。

在 `%LOCALAPPDATA%\dsh-remote-exec\windows-agent.json` 创建本地配置：

```json
{
  "endpoint": "wss://agent.example.com/remote-exec",
  "deviceId": "windows-main",
  "token": "replace-with-a-unique-device-token-of-at-least-32-characters",
  "refreshIntervalMs": 30000,
  "providers": []
}
```

Hub 设备角色与 Windows 配置中的 `deviceId`、token 必须匹配。不要把 token 写到命令行、MCP 参数或日志。安装脚本会收紧配置文件 ACL，并创建当前用户登录触发的计划任务：

```powershell
PowerShell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-windows-agent.ps1
```

Agent 只有在 Hub 校验 `ready` 并返回匹配的 `readyAccepted` 后才显示在线。Hub 每 15 秒发送 WebSocket Ping，标准 WebSocket 客户端会自动返回 Pong；Agent 正常主动断开时，Hub 收到 close 后立即释放设备 ID。若旧 socket 因网络中断成为半开连接，Hub 会在心跳超时后清理。若旧 Agent 仍正常回应 Pong，则需先停止该实例；心跳不会强行替换健康连接。

计划任务以当前用户的受限权限启动，隐藏普通控制台窗口，并在进程异常退出时重启。Agent 日志写入 `%LOCALAPPDATA%\dsh-remote-exec\windows-agent.log`。锁屏或用户注销后，桌面 capability 会变为 blocked/unavailable；恢复交互桌面后，健康刷新会重新上报。

## MCP provider

Windows Agent 使用通用 MCP stdio 网关。固定 Provider 将本机审核过的 MCP tool 映射为稳定 operation。工具清单、命令参数和本机路径不会交给云端；Agent 不开放任意 Shell 或未映射工具。

### 剪映编辑 Provider

当前只使用社区项目 `jianying-edit-mcp` 0.3.0。它不是剪映官方 MCP。新版程序位于 `%APPDATA%\dsh-windows-agent-desktop\mcp\jianying-edit-mcp`，由 Windows Agent 按 MCP stdio 启动。命令为：

```text
%APPDATA%\dsh-windows-agent-desktop\mcp\jianying-edit-mcp\venv\Scripts\python.exe -m jianying_edit_mcp.mcp_server
```

固定 adapter 在本机调用 MCP tool `jy_build`，并校验固定的 tool schema 指纹。素材根目录、MCP 工作目录和剪映草稿目录分别配置，必须彼此分离。Agent 只在已配置素材目录内读取媒体，并在草稿目录创建新的加密预览草稿，不导出或覆盖已有工程。

Electron 的 Provider 卡片显示当前三个目录及启用状态。旧版 `jianying-draft-mcp` 安装器、Provider 配置入口和运行分支已经移除；读取旧版配置时会清除该旧 Provider 及其专属环境变量，不影响其他 Provider。剪映仍需在交互式桌面中运行，生成草稿后由用户在剪映里检查。

Jianying Provider 会在设备 MCP 目录中发布经过本机适配的 `assets_list`、`assets_inspect`、`draft_validate`、`draft_create_preview` 和 `draft_status`。server ID 使用 Provider ID，例如 `jianying__assets_inspect`。云端只收到素材相对路径和媒体元数据；`jy_build`、Windows 绝对路径及目录参数都留在本机。元数据探测默认调用 PATH 中的 `ffprobe`；若未加入 PATH，可在 `jianyingEdit.ffprobePath` 配置其绝对路径。计划校验和草稿创建会检查源区间是否超过素材时长。状态记录保存在工作目录下的 `.dsh-jianying-status`，返回草稿 ID、项目名、状态和时间，不返回本机路径。

### 通用 MCP provider

桌面端的 **添加通用 Provider** 流程适用于本机 stdio MCP server。它先显示 Windows 本机进程启动确认，再运行一次性 `initialize` 和 `tools/list` 探测。探测只把清理后的工具名、schema 和指纹显示在本机，不会发布 capability。选择工具后配置稳定 capability/operation ID、输入和输出 schema，以及需要的参数绑定与输出投影。输入与输出契约中的每个 object 都必须设置 `additionalProperties: false`。未知 schema 关键字和不支持的输入形状会失败关闭。

参数映射支持下列绑定。没有 `argumentMap` 时，经过 operation 输入校验的 JSON 对象会直接传给 MCP tool。

| 绑定 | 用途 |
| --- | --- |
| `{"from":"/prompt"}` | 读取 operation 输入中的一个 JSON Pointer 字段 |
| `{"constant":"draft"}` | 使用本机配置的常量 |
| `{"assetPath":"/media"}` | 将获准素材根目录中的相对路径解析为本机文件 |
| `{"jsonFile":"/plan","assetPathFields":["/assets/*/path"]}` | 暂存输入子树为 JSON 文件，并将指定通配字段解析为获准素材文件 |
| `{"workspaceDirectory":"render"}` | 在工作区根目录内创建唯一的任务工作目录 |

例如，一个媒体 provider 的本机配置可包含如下字段。可执行路径、工具名和 schema 指纹均需要替换为本机实际审核结果。

```json
{
  "id": "dsh.local.media",
  "enabled": false,
  "requiresInteractiveDesktop": true,
  "mcp": {
    "command": "C:\\Tools\\MediaMcp\\server.exe",
    "args": ["--stdio"],
    "cwd": "C:\\Tools\\MediaMcp"
  },
  "sandbox": {
    "assetRoot": "D:\\Media\\approved",
    "workspaceRoot": "D:\\DSH\\media-work"
  },
  "capabilities": [
    {
      "id": "media.edit.jianying",
      "version": "1",
      "operations": [
        {
          "id": "draft.create-preview",
          "version": "1",
          "mcpTool": "replace-with-reviewed-tool-name",
          "schemaHash": "sha256-<64-hex-digits-from-local-tool-inspection>",
          "input": "json",
          "output": "json",
          "idempotent": false,
          "cancellable": false,
          "sideEffects": ["new-draft"],
          "approval": "local",
          "limits": { "timeoutMs": 300000, "maxInputBytes": 65536, "maxOutputBytes": 65536 },
          "inputSchema": {
            "type": "object",
            "properties": {
              "plan": {
                "type": "object",
                "properties": { "assets": { "type": "array", "items": {
                  "type": "object", "properties": { "path": { "type": "string" } },
                  "required": ["path"], "additionalProperties": false
                } } },
                "required": ["assets"], "additionalProperties": false
              }
            },
            "required": ["plan"],
            "additionalProperties": false
          },
          "outputSchema": {
            "type": "object",
            "properties": { "draftId": { "type": "string" } },
            "required": ["draftId"],
            "additionalProperties": false
          },
          "argumentMap": {
            "plan_file": { "jsonFile": "/plan", "assetPathFields": ["/assets/*/path"] }
          },
          "outputMap": { "draftId": "/draft_id" }
        }
      ]
    }
  ]
}
```

`schemaHash` 固定 MCP tool 的输入 schema。Agent 在健康检查和每次调用前重新读取工具清单，缺失或指纹变化时不发布或拒绝该 operation。operation 输入先按 `inputSchema` 校验，映射后的参数再按当前 MCP 输入 schema 校验；MCP 结果先拒绝敏感字段和本机路径，再按 `outputMap` 投影并按 `outputSchema` 校验。映射和目录配置只保存在本机，不进入 capability manifest。标记 `approval: local` 的 operation 会在交互桌面弹出本地确认；拒绝、超时或弹窗不可用时会失败关闭。

输入/输出 schema 使用受限的 JSON Schema 子集。每个对象都要封闭，敏感字段名会被拒绝，`const` 和 `enum` 中的敏感键、本机绝对路径与 `file://` 地址也会被拒绝。输出检查覆盖 MCP 的完整原始结果，包括最终投影会丢弃的字段；发现敏感字段或本机路径时整次调用失败。

`assetRoot` 和 `workspaceRoot` 必须是本机已存在且互不重叠的目录。媒体映射只接受根目录内的相对文件路径，并拒绝路径遍历和越界符号链接。JSON 暂存文件在调用后删除。`workspaceDirectory` 用唯一目录防止任务互相覆盖。上述目录设置只限制网关解析并传给 MCP 的路径，不会收紧 MCP 子进程的 Windows 访问权限。MCP 子进程仍以当前用户身份运行，因此必须审查源码、依赖、网络行为和副作用。对工具本身的文件系统隔离需要另行提供 Windows OS 级沙箱。

操作映射应对 provider 源码、许可证、网络行为和副作用完成审核后再启用。默认 operation 要求每次本机确认。保存已审核 provider 时，Electron 会显示最终 operation 清单和本机根目录，再次要求用户确认。变更任何映射会触发新的审核指纹。

### Provider 恢复

工具缺失、schema 指纹变化或映射错误时，受影响的 operation 会保持不可用。先检查 MCP 命令、工作目录、依赖版本和 `%LOCALAPPDATA%\dsh-remote-exec\windows-agent.log`，再从 Electron 本机重新探测工具。只有在重新审核 provider 来源、依赖、网络访问和副作用后，才更新工具指纹或 operation 映射；确认本机审核摘要并保存后，点击 **启动/重启 Agent** 应用配置。最后确认 Agent 状态恢复且 Hub 只公布已登记 operation。若复核未通过，保持 provider 或 operation 禁用并恢复到最后一个已审核配置。

当前 MCP stdio 适配只接受 JSON-RPC 行协议与 JSON 结构化结果。取消或超时会终止该 provider 的 MCP 进程树，可能同时中断这个进程承载的其他调用；需要独立取消能力的 provider 应为长任务使用独立 MCP server 进程。

## 首期能力与限制

- 内置 `dsh.windows.local/environment.info/system.describe` 报告 Windows 平台与架构。
- 内置 `dsh.windows.local/desktop.interactive/session.status` 探测当前输入桌面；锁屏、服务会话或探测失败时不报告 ready。
- MCP capability 的健康状态独立于内置能力。一个 MCP provider 故障不会隐藏其他 provider。
- 桌面端会在用户明确确认后安装固定版本的剪映 MCP server；仓库不携带 MCP 安装器二进制、真实账号凭据或用户素材。
- 固定工具名和 schema 指纹检查只证明本机 MCP 协议兼容；目标 Windows/剪映版本兼容、剪映内实际打开预览、草稿目录权限和完整副作用仍须在目标机验收。
- 剪映向导配置完成后，Agent 启动会托管 MCP server；停止 Agent 会关闭子进程。Agent 未启动时，MCP server 不会在后台单独运行。

## 多 MCP Server 聚合

Windows Agent 可以在同一设备配置多个本机 stdio MCP Server。每个 Provider 使用稳定且不含秘密的 `id`，并分别设置 `mcp.command`、`mcp.args`、可选 `mcp.cwd`、环境变量、启用状态和 `exposedTools`。只有 `exposedTools` 中明确列出的原始工具名会进入云端目录。新增工具默认不暴露。

```json
{
  "id": "filesystem",
  "enabled": true,
  "requiresInteractiveDesktop": false,
  "mcp": {
    "command": "C:\\Tools\\filesystem-mcp.exe",
    "args": [],
    "cwd": "C:\\Work\\filesystem-mcp"
  },
  "capabilities": [],
  "exposedTools": ["search", "read_file"]
}
```

桌面端 MCP Providers 页面支持新增、编辑、启停和移除。Server ID 不能在编辑时更名，因为云端工具名使用 `<serverId>__<toolName>` 稳定命名。修改命令、工作目录、工具 allowlist 或审核信息会使审核指纹变化，Provider 需重新审核后启用。环境变量保存在 Electron 加密设置中，读取配置和页面状态只显示变量名，不回显变量值。

Agent 通过认证设备 WebSocket 声明可选 `mcp-tools-v1` feature。Hub 只向声明该 feature 的 typed 设备发送 MCP 目录和调用请求。旧协议 v5 设备不需要升级即可继续使用既有 Shell 或 typed operation 接口，但不会收到新的 MCP 请求。

Worker 使用 `execution_mcp_tools_list` 获取指定设备的实时目录，再用 `execution_mcp_tool_call` 调用目录中精确的 `serverId`、工具名、schema 指纹和目录版本。Hub 按设备、Server、工具及 Ticket 授权检查并执行审批和审计。设备还会检查本机启用状态、allowlist、schema 与输入参数。目标离线、目录变化或调用失败时不切换到其他设备，也不自动重放。

该网关当前只转发 MCP `tools/list` 与 `tools/call`，只支持本机 stdio Server。它不暴露 MCP resources、prompts、sampling 或 roots，也不提供 Windows Shell。超时或取消会终止承载该请求的 MCP 子进程，因此同一 Server 上其他并发调用也可能中断。剪映 Provider 可同时保留既有固定 capability/operation 映射，并逐步配置经过审核的 `exposedTools`。关闭 allowlist 或移除 `mcp-tools-v1` feature 可作为回滚方式。
