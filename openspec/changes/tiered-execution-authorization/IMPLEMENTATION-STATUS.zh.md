# 实现状态

## 已实现

- daemon 使用 bubblewrap 隔离命令和 `--prepare`，清理子进程环境，限制可写工作区并默认关闭网络；沙箱内 `/tmp` 使用独立可写 tmpfs。工作根拒绝 `/`、`/home` 和 `/root`；`--read-only-path` 拒绝重新暴露其他受保护主机目录，`--deny-write` 可将工作根内指定的已有路径再挂载为只读；路径配置在启动探测和命令启动时验证。设备专属令牌绑定稳定设备 ID，Hub 提供认证且协议就绪的在线设备快照。
- Hub 保存带 revision 的授权文档，规则限定设备、仓库和能力，并包含决策方式、有效期和撤销状态；旧规则缺少决策方式时按 `always` 读取。配置 `authorizationFile` 后，规则和 revision 通过权限为 `0600` 的临时文件原子替换并跨 Hub 重启保留；旧文件缺少 revision 时按 `0` 读取。旧文件中的 `layers` 字段会被忽略，授权文档下次保存时不再写入该字段。
- Hub 拒绝不支持的授权决策模式，避免持久化或 API 输入产生未声明的策略行为。
- Shell 发送 RPC 前执行云端策略判断。匹配规则按最严格模式决策；未匹配授权时按 `ask` 处理。`delegate` 复用当前 DSH Session 的 Auto Review 结果，否则请求用户批准；`ask` 请求用户批准；`never` 拒绝。设备现场确认能力保持拒绝关闭。
- 协议版本提升到 4。每条执行 RPC 携带授权文档 revision、一次性决策、策略模式、脱敏授权/审批来源及能力集合；daemon 校验上下文并独立拒绝缺少读/写/进程能力、设备能力和超出本机代理配置的网络能力。用户审批等待期间若授权 revision 改变，云端拒绝用旧审批结果启动命令。
- 多条有效规则同时匹配同一设备、项目和能力时，按最严格决策模式生效，与规则保存顺序无关。
- daemon 对工作区与沙箱拒绝返回专用 RPC 错误码。云端将拒绝转换成退出码 `126` 的 Shell 结果；断连和超时仍作为执行器故障。Host/daemon 本机日志记录决策和命令结果，命令文本经过常见凭据模式脱敏。
- 云端在发出 RPC 前拒绝凭据命名的环境变量，并移除 `DSH_*` 内部变量；daemon 仅从已验证工作区身份重建固定的 Superagent 元数据，再按本机白名单过滤其他子进程变量。由于任意命令文本无法可靠识别所有秘密，文档要求不要将凭据嵌入命令。
- 工作区准备失败使用独立 RPC 错误码，并转换为退出码 `1` 的 Shell 结果；用户命令不会启动，连接仍可继续使用。详细诊断只写在执行主机日志，并对常见内联凭据格式脱敏。
- Superagent checkout 的 HTTPS origin 不接受内嵌用户名或令牌，避免 Git 将凭据写入命令可读取的 `.git/config`；SSH origin 与不含 userinfo 的 HTTPS origin 仍按仓库身份校验。
- Shell 插件支持可选本机 JSONL 审计档案，决策与结果记录共享 execution ID，并记录解析后的策略模式、脱敏后的授权/审批引用、退出码、超时和取消状态。档案按 UTC 日期分片、权限限制为目录 `0700` / 文件 `0600`，默认保留 30 天并在启动时清理过期文件。开启档案后，授权决策无法写入会阻止命令发送；命令结束后的结果写入失败会报告到 Host 服务日志。
- DSH 新增 Host Remote API 和 Client 执行设置页源码。页面显示当前在线设备；卡片挂载、连接重置、标签页重新显示时刷新设备快照，卡片挂载且标签页可见期间每 30 秒刷新；离线设备授权规则继续保留。设备读取与授权读取/保存错误分开呈现：失败时保留上次设备快照及授权草稿，后台设备刷新不会清除保存失败或 revision 冲突提示。页面支持规则编辑/撤销、revision 冲突、重试及扩大授权前确认。撤销要求没有其他草稿，并只提交该撤销，避免一并保存其他修改；规则文档不改变 daemon 本地上限。

## 验证与未完成项

- remote-exec TypeScript 6.0.3 `tsc --noEmit` 和两个仓库的 `git diff --check` 通过；OpenSpec 增加了含凭据 HTTPS origin 的拒绝场景。
- DSH 仓库级 `pnpm run typecheck` 的 5 项检查通过；当前 `pnpm run build` 的 9 项构建门禁通过，包含 Host、Client、Desktop、Web bundles 与聚合检查。Remote controller/API remotes 的 Host/Client TypeScript builds、controller/设置页 bundles、Typert 生成（31 个包）和 `pnpm run verify-package-dependencies`（86 个包）也曾通过。
- 新增功能相关的 `verify-export-jsdoc`、`verify-package-readme-model-experience`、client/config/plugin catalogs、Cordis catalog 和 doc graph 定点检查通过。全量 `doc-sync` 曾报告 33 项通过、10 项失败；随后修复了新 API 的 JSDoc、服务目录、包目录和双语记录，未重跑全量门禁。当前全仓双语配对检查只报告 `docs/cordis-disposer.md` 配对缺失和 `conversation-request-flow` Mermaid 块不一致；单独重跑的 `verify-cli-help` 通过。`verify-repository-references` 报告 `python/sdk/uv.lock` 中的 commit hash。
- 本轮通过主机权限只读检查确认 Ubuntu WSL2 为 `Running`，内核为 Linux 6.18.33.1，`/usr/bin/bwrap` 已安装，`dsh-remote-exec.service` 为 `active`，最新日志显示 daemon 已连接 `ws://127.0.0.1:17777`。最近 100 条日志未发现沙箱就绪记录；当前服务未部署本次改造，且没有运行隔离命令，因此 WSL namespace 支持、bubblewrap 实际限制和受控网络行为仍未验证。
- 本轮未运行 OpenSpec 行为、RPC 并发、审计、沙箱拒绝路径或 Client 浏览器测试；全量 `doc-sync` 包含的 documentation standard tests 子门禁曾随命令执行。WSL/bubblewrap 的实际隔离和网络访问也未验证，`tasks.md` 复选框保持未勾选。
- 设备现场确认 provider 与 Git 凭据代理未实现。设备动作保持拒绝关闭；私有仓库的认证 clone/push 失败关闭，执行端不挂载主机 Git/SSH 凭据。
