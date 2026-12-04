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

计划任务以当前用户的受限权限启动，隐藏普通控制台窗口，并在进程异常退出时重启。Agent 日志写入 `%LOCALAPPDATA%\dsh-remote-exec\windows-agent.log`。锁屏或用户注销后，桌面 capability 会变为 blocked/unavailable；恢复交互桌面后，健康刷新会重新上报。

## MCP provider

通用 provider 在受 ACL 保护的本地 JSON 配置中固定 MCP server 的绝对可执行路径、参数、工作目录、环境变量、稳定 capability ID 和 tool 名映射。云端 invocation 不能选择工具名。

### 剪映草稿 provider

首期固定适配社区项目 [jianying-draft-mcp](https://github.com/Angelo236/jianying-draft-mcp) v0.1.1，源码 commit 为 `bbdc5b2bf8bc7d9ac2ec3184770fcfd8c6976731`。该项目按 Apache-2.0 发布，并在 `THIRD_PARTY_NOTICES.md` 和 `constraints-tested.txt` 中记录直接依赖与测试环境依赖；它生成可编辑草稿并提供显式安装操作。维护者说明 Windows 剪映兼容性尚待目标机验证。`install_draft` 成功只表示新草稿目录已写入，用户仍需在剪映中打开并检查。

安装前先固定 tag 对应 commit，并审核该 commit 的源码、许可证、依赖清单、MCP 工具 schema 和运行时网络访问。仅在审核通过后，使用当前用户的独立 Python 3.12 虚拟环境安装，不要安装到系统 Python：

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
- 本仓库尚不携带剪映 MCP server、剪映安装器、真实账号凭据或可用的 Jianying tool 名称。完成部署前，需要在目标 Windows 机器安装并盘点对应 MCP server，再将实际 operation 映射写入本机配置。
