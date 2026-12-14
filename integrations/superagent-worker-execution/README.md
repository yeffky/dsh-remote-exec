# Superagent Worker 执行路由

接入补丁基于 Superagent `8c32a9d`。Worker 使用 `execution_discover` 获取本地运行环境、Shell 目标和 typed 能力，再按需调用 `execution_manifest` 与 `execution_invoke`。这些工具绑定当前 Ticket，由 Hub 处理设备、快照和授权检查。

在 Superagent 源码根目录应用补丁，并使用同一版本的 `dsh-remote-exec` Hub 和 Shell 插件构建目标环境。

```sh
git apply --check /path/to/dsh-remote-exec/integrations/superagent-worker-execution/superagent-worker-execution.patch
git apply /path/to/dsh-remote-exec/integrations/superagent-worker-execution/superagent-worker-execution.patch
```

剪映 `assets.list` 由新版 Windows Agent 提供。输入 `{}` 列出已配置素材根的一页，`directory` 使用相对目录，`offset` 使用上一页返回的 `nextOffset`。执行的是受限文件枚举，只返回目录或媒体相对路径和大小。`draft.create-preview` 继续生成可在剪映中预览的草稿。

验收时保留 `windows-main` 在线，并让 Shell daemon 离线。剪映任务应发现 `windows-main` 并请求审批 `assets.list`，随后可用素材相对路径创建草稿。再验证显式绑定的 Shell 设备上线后，仓库任务可继续走原有远程 Shell。如果设备或能力不存在、审批未通过，Worker 应报告相应状态。
