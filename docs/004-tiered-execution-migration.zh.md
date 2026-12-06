# 执行授权改造迁移说明

## 当前实现

本阶段已把 daemon 的命令启动改为 bubblewrap 沙箱，并将默认可写主机挂载限制到当前请求的 Ticket 工作区。`/tmp` 是隔离且可写的临时文件系统；系统工具目录和 `/etc` 只读；网络、主机 home、SSH 目录和额外设备不可见；子进程环境只保留固定变量和显式白名单。云端在发送 RPC 前拒绝凭据命名的环境变量并移除 `DSH_*` 内部变量；daemon 仅从工作区身份重建固定的 Superagent 元数据，再按本机配置过滤子进程环境。常见命令文本和审批引用会脱敏，但任意命令文本中的秘密无法可靠识别，文档要求不要把凭据嵌入命令。`--prepare` 与普通 Shell 命令使用同一启动器。沙箱无法启动时，daemon 拒绝执行。

Hub 现在要求设备专属令牌，并将令牌绑定到稳定设备 ID。协议版本为 5；旧 daemon 会被拒绝。每条 Shell RPC 都带有版本化授权决定、策略文档 revision、决策模式、授权/审批引用和能力集合；ready 握手还包含限长、带 digest 的环境能力摘要。daemon 校验字段后，再按本机沙箱上限拒绝未开放的网络和设备能力。设备列表只包含完成认证和握手的在线设备，并且不返回令牌、主机名、绝对路径或沙箱错误文本。

Hub 使用按设备、GitHub 仓库和能力范围限定的授权规则决定是否执行或进入审核。没有匹配规则时按 `ask` 处理；重叠规则采用最严格的决策方式。规则可撤销，并可通过 `authorizationFile` 持久保存。旧规则缺少决策方式时按原有 `always` 语义读取；下一次保存会写入显式值。Shell 调用发送前先执行云端判断：`always` 静默执行；`delegate` 在当前 DSH Session 使用 Auto Review 时复用该次审核结果，否则请求用户批准；`ask` 请求用户批准；`never` 拒绝。取消、拒绝和审批服务不可用时均不发送执行请求。`device` 能力目前始终拒绝，因为还没有设备现场确认提供者。旧授权文件中的 `layers` 字段会被忽略，后续保存不再写入该字段。

Superagent 工作区只接受不含 userinfo 的 GitHub HTTPS origin。带用户名或令牌的 URL 会被拒绝，避免凭据留在 `.git/config` 并被授权命令读取；认证 Git 操作需等待独立凭据代理实现。

DSH Host Remote API 提供在线设备快照、授权文档读取和 revision 校验后的原子更新。Client 设置页显示当前在线设备，并编辑授权草稿；离线设备的规则仍保留。保存冲突可读取最新文档并保留当前草稿；扩展设备、仓库、能力、有效期或降低审核强度前会提示确认。Host/Client 已接入 Web App profile；仓库级 Host/Client typecheck 和相关 package bundles 已通过，浏览器行为尚未验证。

策略拒绝和 daemon 沙箱拒绝会以退出码 `126`、stderr 原因返回标准 Shell 结果；连接断开和请求超时仍按执行器故障报告。执行决策和结果写入本地 daemon/Host 服务日志。Shell 插件可通过 `auditDirectory` 额外保存按 UTC 日期分片的 JSONL 审计档案，`auditRetentionDays` 默认 30 天并限制为 1 至 3650 天；目录权限为 `0700`，文件权限为 `0600`。记录包含解析后的策略模式、授权或审批引用；插件启动时删除过期日文件。启用档案后，决策记录无法落盘会阻止命令发送给 daemon；命令结束后的结果落盘失败会记录在 Host 服务日志。

受控 HTTPS 代理现由沙箱内 loopback 代理、daemon 本地连接代理和 Hub 域名检查组成。命令的网络能力经当前 Shell RPC 绑定到执行 ID；Hub 只接受该执行期间发起的隧道，并校验云端允许域名；daemon 另校验本机域名列表并在执行主机发起目标连接。命令没有直连网络接口，因此不能绕过代理环境变量检查。仅允许 443 端口。默认拒绝私有和保留地址解析；只有本机操作者配置 `--network-allow-private` 后，允许域名才能解析到内网地址。缺少网络能力、任一域名列表不匹配或目标连接失败时，连接在代理建立前失败并记录拒绝原因。

## 部署配置变化

Hub 配置必须至少列出一台设备。每台设备的 ID 需唯一，令牌需独立且至少 32 个字符：

```yaml
devices:
  - id: personal-wsl
    name: Personal WSL
    token: <生成的设备专属随机令牌>
```

建议同时配置 `authorizationFile`，例如 `/var/lib/dsh-remote-exec/authorization.json`，使 Client 保存的规则和单调递增的 revision 在 Hub 重启后保留，避免旧页面在重启后覆盖新规则。文件由 Hub 以临时文件和 `0600` 权限原子替换；没有 revision 字段的旧文件按 revision `0` 读取。

如需独立归档 Host 审计事件，可在 `bash-remote` 配置中设置 `auditDirectory` 和 `auditRetentionDays`。留空 `auditDirectory` 时事件仍写入 Host 服务日志，但不会创建 JSONL 归档。

daemon 使用匹配的配置启动：

```sh
node lib/daemon.js \
  --endpoint wss://<hub-host>:7777 \
  --device-id personal-wsl \
  --token <同一设备专属随机令牌> \
  --work-root /opt/state/superagent/work
```

旧共享令牌不能再用于设备认证。升级前需同时更新 Hub 与 daemon，并确认两边设备 ID、令牌完全一致。不要把真实令牌提交到代码仓库或放进命令历史；生产部署应通过受控环境变量或服务凭据注入。

公网部署应在 Hub 前配置 TLS 入口，保留 `Authorization` 请求头，并将 WebSocket 请求转发到 Hub 的私有监听端口；daemon 通过 `wss://` 连接。明文 `ws://` 只用于 loopback 或可信隔离网络，不要让设备 Bearer 令牌经过不可信网络。

升级和回滚必须将 Hub 与 daemon 作为一组处理：先备份当前 Hub 配置、授权 JSON 文件和两端可执行版本，再同时切换协议版本 5 的 Hub 与 daemon。若需回滚，停止新版本两端并一起恢复到先前兼容的 Hub/daemon 版本及配置备份；不要让新 Hub 与旧 daemon 混跑。恢复后检查在线设备身份、能力快照和授权 revision，再恢复接收任务。若新版本令牌曾暴露，应先轮换设备专属令牌；回滚旧版共享令牌时只在受信网络中短暂启用，并尽快重新升级到设备专属凭据配置。

daemon 默认使用 `bubblewrap`。WSL/Linux 内核必须允许 user、mount、PID、IPC、UTS 和 network namespaces；缺少 `bwrap` 或任一必要能力时，Hub 会看到设备不可执行，Shell 调用失败关闭。`--work-root` 必须指向专用目录，不能是 `/`、`/home` 或 `/root`。可用 daemon 日志和在线设备的沙箱状态检查启动结果。`--sandbox-mode off` 只用于诊断，云端不会把这种设备选作 Shell 执行目标。`--read-only-path` 可显式暴露额外的只读工具目录，但拒绝 `/`、`/home`、`/root`、`/mnt`、`/media`、`/run`、`/tmp`、`/dev`、`/proc` 和 `/sys` 及其子路径，避免重新挂入默认隐藏的主机目录。可用 `--deny-write` / `SANDBOX_DENY_WRITE_PATHS` 将工作根内的已有文件或目录额外挂载为只读；拒绝写路径必须是非符号链接，并且不能与 `deny-read` 路径重叠。

网络 egress 仍默认关闭。云端 Hub 用 `network.allowedDomains` 配置云端域名上限；daemon 用可重复的 `--network-allow-domain <domain>` 或 `SANDBOX_NETWORK_ALLOW_DOMAINS` 配置执行主机上限，两边都必须匹配。`*.example.com` 只匹配其子域，不包含根域。只有本机显式配置 `--network-allow-private` 时，目标域名才可解析到私有或保留地址。Shell 网络请求仍须通过 `network` 能力授权。`--prepare` 只在本次 Shell 请求也具有网络授权时才能使用此代理；普通 `git status` 等请求不会隐式授权 clone。可预先准备 checkout；daemon 会检查其 `origin` 与请求仓库一致。不要关闭隔离或把 Git/SSH 凭据挂载进沙箱。当前代理只建立 TLS 隧道，不会注入 Git 凭据。

## 尚未完成

bubblewrap 默认关闭直连网络；允许目标的域名约束 HTTPS 隧道代理已实现，但不注入 Git 凭据。需要认证的私有仓库 clone/push 仍失败关闭，直到独立的凭据代理变更落地。审计档案和沙箱行为尚未经过运行时验证；按此前要求未运行 OpenSpec 行为、集成或 UI 测试，因此 `tasks.md` 的复选框仍保持未勾选。Client bundles 已构建，浏览器行为尚未验证。当前执行策略、设备现场确认和沙箱能力仍以本机 daemon 的强制限制为上限。
