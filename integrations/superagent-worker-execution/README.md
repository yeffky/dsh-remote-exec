# Superagent Worker 执行路由

接入补丁基于 Superagent `8c32a9d`。Worker 使用 `execution_discover` 获取本地运行环境、Shell 目标和 typed 能力，再按需调用 `execution_manifest` 与 `execution_invoke`。这些工具绑定当前 Ticket，由 Hub 处理设备、快照和授权检查。

本补丁还提供动态 MCP 门面。`execution_mcp_tools_list` 按明确的设备 ID 返回该设备当前允许暴露的工具目录。`execution_mcp_tool_call` 把调用路由到同一设备，并要求沿用目录版本和 schema 指纹。Hub 按设备、Server、工具及 Ticket 授权执行审批、审计与取消。Agent 的本机 allowlist 再次限制实际可调用范围。没有 MCP 授权时会进入现有审批流程，不能通过 Shell 绕过拒绝。

设备侧首期只支持本机 stdio MCP 的 `tools/list` 和 `tools/call`。Worker 不会获得 MCP 子进程命令、工作目录、环境变量值或设备绝对路径。一个任务选择某台设备后，目录刷新或调用失败时不自动改派到其他在线设备。

在 Superagent 源码根目录应用补丁，并使用同一版本的 `dsh-remote-exec` Hub 和 Shell 插件构建目标环境。

```sh
git apply --check /path/to/dsh-remote-exec/integrations/superagent-worker-execution/superagent-worker-execution.patch
git apply /path/to/dsh-remote-exec/integrations/superagent-worker-execution/superagent-worker-execution.patch
```

剪映 `assets.list` 由新版 Windows Agent 提供。输入 `{}` 列出已配置素材根的一页，`directory` 使用相对目录，`offset` 使用上一页返回的 `nextOffset`。执行的是受限文件枚举，只返回目录或媒体相对路径和大小。`draft.create-preview` 继续生成可在剪映中预览的草稿。

通过动态 MCP 网关时，Jianying Provider 暴露 `assets_list`、`assets_inspect`、`draft_validate`、`draft_create_preview` 和 `draft_status`。调用顺序是先列素材，再检查所选素材元数据，校验计划后创建预览。创建时提供稳定唯一的 `draftId`；如果调用超时，用 `draft_status` 查询，不要用同一 ID 重试创建。不要直接调用原始 `jy_build`，它只应由本机适配器接收经过路径限制的参数。元数据探测要求 Windows Agent 能运行 `ffprobe`。

草稿计划必须使用 `main` 作为主时间线数组字段，不能写成 `main_track`。每个素材的 `id` 必须唯一，且只包含 ASCII 字母、数字、下划线或连字符。文件扩展名保留在 `path` 中，路径必须使用 `assets.list` 返回的相对路径。默认帧率为 30 fps。主轨片段需要连续，源起点、源终点、目标起点和目标终点都要落在帧边界上，`duration_us` 必须同时等于源区间和目标区间的长度。

`assets.list` 不返回视频时长。不要根据文件大小或示例计划猜测片段时长。需要从可靠媒体元数据获得每个视频可用的起止时间，再按实际帧率生成时间轴。当前的 `invalid Jianying draft plan` 若由本地计划校验器返回，表示计划结构被拒绝，不能说明素材是否已导入剪映。

如需让后台任务跨 task/session 使用这两项能力而不逐次请求人工审批，在当前生效的 `authorization.environmentGrants` 中为每台合格设备增加一条 grant。两台设备分别使用自己的真实 `deviceId`；路由器可以在具备匹配授权的设备间选择。若 Hub 配置了 `authorizationFile`，该文件中的授权快照优先；把这些条目加入文件的 `environmentGrants` 数组。授权只匹配对应设备、provider、capability 和列出的 operation/version。

```json
[
  {
    "id": "jianying-windows-1-operations",
    "deviceId": "replace-with-first-windows-device-id",
    "provider": "dsh.jianying.local",
    "capability": "media.edit.jianying",
    "scope": "device",
    "mode": "always",
    "expiresAt": "2027-12-31T23:59:59.000Z",
    "preapprovedOperations": [
      { "id": "assets.list", "version": "1" },
      { "id": "draft.create-preview", "version": "1" }
    ]
  },
  {
    "id": "jianying-windows-2-operations",
    "deviceId": "replace-with-second-windows-device-id",
    "provider": "dsh.jianying.local",
    "capability": "media.edit.jianying",
    "scope": "device",
    "mode": "always",
    "expiresAt": "2027-12-31T23:59:59.000Z",
    "preapprovedOperations": [
      { "id": "assets.list", "version": "1" },
      { "id": "draft.create-preview", "version": "1" }
    ]
  }
]
```

如果通过插件启动配置而不是授权文件配置，额外填写 `projectId: null`、`taskId: null` 和 `revokedAt: null`。其他 operation、不同 operation version、过期或撤销的 grant 仍按既有审批策略处理；匹配到 task/project 的 `ask`、`delegate` 或 `never` 规则时，更严格规则优先。素材根目录、请求 schema、草稿计划校验和新建草稿限制不变。

验收时让两台授权设备在线，并让 Shell daemon 离线。剪映任务可由路由器选中任一设备，直接读取素材列表并创建预览草稿，不请求逐次审批。未列入 grant 的操作仍按原策略审批；设备或能力不可用时，Worker 应报告相应状态。再验证显式绑定的 Shell 设备上线后，仓库任务仍走原有远程 Shell。
