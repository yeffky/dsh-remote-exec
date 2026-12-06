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

通用 provider 在受 ACL 保护的本地 JSON 配置中固定 MCP server 的绝对可执行路径、参数、工作目录、环境变量、稳定 capability ID 和 tool 名映射。云端 invocation 不能选择工具名。

Windows Electron 桌面端提供 **MCP Providers → 配置剪映 MCP** 的专用流程。用户选定三个本地目录并确认来源、许可证、网络行为和副作用后，桌面端才会安装固定版本、探测工具 schema，并登记剪映 provider。Provider 配置只写入本机加密设置；Agent 启动时自动启动该 MCP stdio 子进程，Agent 停止时关闭它，不需要额外启动入口。桌面端不会自动启动剪映，也不会自动创建或导出草稿。

### 剪映草稿 provider

首期固定适配社区项目 [jianying-draft-mcp](https://github.com/Angelo236/jianying-draft-mcp) v0.1.1，源码 commit 为 `bbdc5b2bf8bc7d9ac2ec3184770fcfd8c6976731`。该项目按 Apache-2.0 发布，并在 `THIRD_PARTY_NOTICES.md` 和 `constraints-tested.txt` 中记录直接依赖与测试环境依赖；它生成可编辑草稿并提供显式安装操作。维护者说明 Windows 剪映兼容性尚待目标机验证。`install_draft` 成功只表示新草稿目录已写入，用户仍需在剪映中打开并检查。

桌面端专用向导将项目固定到以下仓库 commit，并在应用数据目录内创建独立 Python 3.12 虚拟环境，不安装到系统 Python。首次安装会连接 GitHub 和 Python 包源下载源码与依赖；该安装行为需要用户在桌面端明确确认。桌面端会要求选择已存在的素材目录、MCP 工作目录和剪映草稿目录，并拒绝素材目录与工作/草稿目录重叠。剪映草稿目录必须是用户从剪映设置中核实的真实目录。

完成源码、许可证、依赖、MCP 工具 schema 和运行时网络访问审核后，用户可在 Electron 的 Provider 页面运行 **配置剪映 MCP**。向导检查 `get_capabilities`、`validate_draft_plan`、`create_draft`、`install_draft` 四个固定工具及其 schema 指纹，再登记固定 adapter。MCP 安装或工具探测失败时不会登记 provider。Agent 配置会要求用户再确认一次审核记录；确认后仍需点击 **启动/重启 Agent** 才会应用配置。

如需脱离 Electron 手工安装或排障，可在当前用户的独立 Python 3.12 虚拟环境中执行：

```powershell
py -3.12 -m venv "$env:USERPROFILE\.venvs\jianying-draft-mcp"
& "$env:USERPROFILE\.venvs\jianying-draft-mcp\Scripts\python.exe" -m pip install "git+https://github.com/Angelo236/jianying-draft-mcp.git@bbdc5b2bf8bc7d9ac2ec3184770fcfd8c6976731"
& "$env:USERPROFILE\.venvs\jianying-draft-mcp\Scripts\jianying-draft-mcp.exe" --version
```

把下列路径改成目标机真实路径。`JIANYING_ASSET_ROOT` 是允许读取素材的根目录，`JIANYING_WORKSPACE` 保存 MCP 私有生成记录和草稿，`JIANYING_DRAFT_ROOT` 必须是用户从剪映设置确认的草稿目录。不要把工作目录放在素材根目录内。

```json
{
  "id": "dsh.jianying.local",
  "adapter": "jianying-draft-mcp",
  "requiresInteractiveDesktop": true,
  "mcp": {
    "command": "C:\\Users\\<user>\\.venvs\\jianying-draft-mcp\\Scripts\\jianying-draft-mcp.exe",
    "args": [],
    "env": {
      "JIANYING_ASSET_ROOT": "D:\\Media\\approved",
      "JIANYING_WORKSPACE": "D:\\DSH\\jianying-work",
      "JIANYING_DRAFT_ROOT": "D:\\剪映草稿目录"
    }
  },
  "capabilities": [],
  "jianyingDraft": {
    "assetRoot": "D:\\Media\\approved",
    "toolSchemaHashes": {
      "getCapabilities": "sha256-<64-hex-digits>",
      "validatePlan": "sha256-<64-hex-digits>",
      "createDraft": "sha256-<64-hex-digits>",
      "installDraft": "sha256-<64-hex-digits>"
    }
  }
}
```

先在完整 Windows Agent 配置中填入 provider 的 MCP command 和本地路径，执行 `pnpm build` 后运行 `pnpm run inspect:jianying-mcp -- <windows-agent-config>`。它只输出四个固定工具名对应的 schema 指纹，不输出原始 schema 或本机路径。将指纹复制到 `toolSchemaHashes` 后再启动 Agent。Adapter 只绑定 `get_capabilities`、`validate_draft_plan`、`create_draft` 和 `install_draft`；provider 版本必须为 `0.1.1`，并且 MCP 必须确认安装功能已启用，否则 capability 保持不可用。

远程计划只可使用 `JIANYING_ASSET_ROOT` 下的相对素材路径。Adapter 会拒绝绝对路径、UNC、盘符、`..` 和逃逸根目录的符号链接；计划文件只在调用期间暂存并随后删除。草稿新建在剪映草稿根目录，不返回本机路径。首期只创建新草稿，不导出、覆盖或删除已有工程。

### 通用 MCP provider

其他 provider 仍使用显式工具映射，例如：

```json
{
  "id": "media.edit.jianying",
  "requiresInteractiveDesktop": true,
  "mcp": {
    "command": "C:\\Tools\\JianyingMcp\\server.exe",
    "args": ["--stdio"],
    "cwd": "C:\\Tools\\JianyingMcp"
  },
  "capabilities": [
    {
      "id": "project.export",
      "version": "1",
      "operations": [
        {
          "id": "timeline.export",
          "version": "1",
          "mcpTool": "replace-with-the-tool-name-advertised-by-the-installed-server",
          "input": "json",
          "output": "json",
          "idempotent": false,
          "cancellable": false,
          "sideEffects": ["media-export"],
          "approval": "local",
          "limits": { "timeoutMs": 300000, "maxInputBytes": 65536, "maxOutputBytes": 65536 }
        }
      ]
    }
  ]
}
```

配置中的 MCP tool 映射是 allowlist。Agent 可查询本机 `tools/list` 验证映射，但云端不能调用任意 MCP tool。进程环境只继承少量系统变量，额外变量必须显式配置。标记 `approval: local` 的 operation 会在交互桌面弹出本地确认；拒绝、超时或弹窗不可用时会失败关闭。

当前 MCP stdio 适配只接受 JSON-RPC 行协议与 JSON 结构化结果。取消或超时会终止该 provider 的 MCP 进程树，可能同时中断这个进程承载的其他调用；需要独立取消能力的 provider 应为长任务使用独立 MCP server 进程。

## 首期能力与限制

- 内置 `dsh.windows.local/environment.info/system.describe` 报告 Windows 平台与架构。
- 内置 `dsh.windows.local/desktop.interactive/session.status` 探测当前输入桌面；锁屏、服务会话或探测失败时不报告 ready。
- MCP capability 的健康状态独立于内置能力。一个 MCP provider 故障不会隐藏其他 provider。
- 桌面端会在用户明确确认后安装固定版本的剪映 MCP server；仓库不携带 MCP 安装器二进制、真实账号凭据或用户素材。
- 固定工具名和 schema 指纹检查只证明本机 MCP 协议兼容；目标 Windows/剪映版本兼容、剪映内实际打开预览、草稿目录权限和完整副作用仍须在目标机验收。
- 剪映向导配置完成后，Agent 启动会托管 MCP server；停止 Agent 会关闭子进程。Agent 未启动时，MCP server 不会在后台单独运行。
