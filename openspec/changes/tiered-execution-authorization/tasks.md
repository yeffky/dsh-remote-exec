# Tasks

> 实现状态见 [IMPLEMENTATION-STATUS.zh.md](IMPLEMENTATION-STATUS.zh.md)。复选框保留未勾选，直到对应的类型、行为或集成验证真正运行；本轮没有运行测试。

## 1. 有范围的授权模型

- [ ] 1.1 为 `Scoped grants govern execution` 和 `Grants have explicit scope and lifetime` 定义授权、请求能力、审核委派及决策类型；运行类型测试，确认缺少范围、不支持的能力名和已过期授权都会被拒绝。
- [ ] 1.2 为 `Approval gates precede execution` 实现静默执行、委派审核、用户审批和拒绝的策略解析；运行行为测试覆盖每种结果，并确认重叠授权始终采用最严格的决策方式。
- [ ] 1.3 为 `Every execution is audited` 记录授权决策、授权引用、审核/用户结果、命令结果和脱敏值；运行审计测试覆盖启动前拒绝及凭据脱敏，并记录审计字段和保留策略。
- [ ] 1.4 为 `Grants have explicit scope and lifetime` 实现授权创建、过期和撤销；运行测试确认撤销或过期后不能再授权新请求，并补充配置说明。
- [ ] 1.5 为 `Physical device actions require explicit local authorization` 落实本地确认要求；运行测试确认远程授权和审核结果不能放行需要设备现场确认的动作，并说明不支持设备动作时的结果。

## 2. 设备身份、Hub 和 RPC

- [ ] 2.1 为 `执行设备具有经过认证的稳定身份` 增加 daemon 稳定 ID 和设备专属认证绑定；运行测试验证跨重连身份稳定、身份/凭据不匹配拒绝、重复在线 ID 处理正确，并更新 daemon 配置文档。
- [ ] 2.2 为 `Client 可读取当前在线执行设备清单` 增加 Hub 在线快照及 Host Remote API；运行协议测试确认只返回在线设备、断开后清单更新，且响应不含令牌、绝对路径或凭据。
- [ ] 2.3 为 `Shell work runs on the execution host` 和 `Host disconnection is fail-closed` 验证设备清单查询不会改变执行路由；运行测试确认清单为空或设备断开时 Shell 不回退到本地执行。

## 3. WSL/Linux 沙箱强制执行

- [ ] 3.1 为 `Sandbox configuration is validated before execution` 实现后端功能探测和配置验证；运行测试确认不支持挂载、namespace 或网络限制时会在进程启动前拒绝，并记录支持的 WSL/Linux 前置条件。
- [ ] 3.2 为 `Writes are confined to the ticket directory`、`Reads are denied for named sensitive paths` 和 `The sandbox does not leak the parent environment` 实现操作系统级工作区挂载、敏感路径拒绝、环境清理和进程/设备限制；运行测试证明越权写入不改变目标、SSH 路径不可读且 daemon 凭据不在子进程环境中。
- [ ] 3.3 为 `Network is denied by default` 实现默认拒绝网络和允许目标的代理路径；运行测试确认禁止目标无法连接、允许目标通过受控路径连接，并补充网络配置说明。
- [ ] 3.4 为 `Sandbox configuration is validated before execution` 拒绝符号链接逃逸和授权根目录外的路径遍历；运行测试覆盖深层符号链接、`..` 路径及拒绝挂载路径。
- [ ] 3.5 为 `Sandbox setup cannot enforce the requested limits` 使 `sandboxMode` 报告与当前已验证后端一致；运行测试确认 daemon 未隔离时 Shell provider 不报告 workspace-write，并说明兼容行为。

## 4. Prepare 命令和工作区生命周期

- [ ] 4.1 为 `Every command entry point uses the sandbox` 让 `--prepare` 经由与用户命令相同的沙箱和授权路径运行；运行准备命令测试确认其路径、环境、网络限制一致且产生日志。
- [ ] 4.2 为 `A preparation command needs an unavailable capability` 和 `The sandbox does not leak the parent environment` 要求 Git/网络能力显式授权，并禁止继承 daemon 凭据文件；运行测试确认缺少受限凭据机制时私有仓库准备失败关闭，并更新安装示例。
- [ ] 4.3 为 `Writes are confined to the ticket directory` 在每条命令前重新校验工作区所有权、仓库身份、规范化根目录及符号链接安全；运行测试确认 ticket/工作区不匹配和根目录逃逸在 Bash 启动前被拒绝。

## 5. Client 设备与授权设置页

- [ ] 5.1 为 `Client shows the current online execution devices` 实现 DSH client 设置页设备列表；运行 client 测试覆盖在线、空列表、设备断开和无敏感字段，并验证窄屏布局及加载状态。
- [ ] 5.2 为 `Client lets the operator manage scoped authorization rules` 实现规则列表、编辑草稿、保存和撤销；运行测试覆盖设备 ID、项目范围、能力、决策模式、有效期、离线设备规则保留及高权限变更确认。
- [ ] 5.3 为 `Client settings cannot expand daemon-enforced limits` 将云端规则编辑与 daemon 本地上限分离；运行 Host/daemon 集成测试确认客户端无法放宽路径、网络、凭据或设备限制。
- [ ] 5.4 为 `The settings page reports loading and operation failures` 实现读取/保存失败和 revision 冲突处理；运行测试确认重试可用、草稿保留、失败时规则仍可见且不会假报保存成功。
- [ ] 5.5 复用 DSH Settings/Plugins 注册扩展点和表单/通知/加载组件；运行 client 包构建与浏览器测试，并补齐中文 locale 文案及用户操作文档。

## 6. DSH 审批与云端 Shell 集成

- [ ] 6.1 为 `Approval gates precede execution` 将远程 Shell provider 接入 `ctx.approval` 一次性用户决策，以及已配置的审核器/permission preset；运行审批测试覆盖 allowed-once、拒绝、取消、回答器不可用和超出委派范围后的用户升级。
- [ ] 6.2 为 `Scoped grants govern execution` 仅向 daemon 发送必要的有范围授权上下文；运行 RPC payload 测试确认不包含绝对主机路径、原始凭据或审核器推理过程。
- [ ] 6.3 为 `Routine work fits an active grant` 保持有效授权内的常规 Shell 工作静默，仅在需要决策、完成或故障时通报；运行工具呈现测试覆盖有效授权和越权请求，并更新用户配置文档。
- [ ] 6.4 为 `Approval gates precede execution` 保留 `ctx.shell` 替换方式，并让 `ctx.subprocess` 继续本地执行；运行 profile composition 测试确认远程 Shell 不会替换本地初始化/会话恢复的 subprocess。

## 7. 发布和集成验证

- [ ] 7.1 为 `Sandbox setup cannot enforce the requested limits` 增加明确的迁移配置及未隔离直接执行警告；运行迁移测试确认现有配置报告未隔离状态，且后端验证前不能启用自主授权。
- [ ] 7.2 增加 daemon 到云端及 client 的集成测试，覆盖设备上线/离线、规则保存、授权内执行、审核/用户审批、拒绝、取消、沙箱失败、prepare 和审计重建；运行测试确认进程启动状态、列表快照和结构化结果正确。
- [ ] 7.3 更新 README、部署示例和 OpenSpec capability 文档，说明设备 ID/专属凭据、在线列表范围、授权规则配置、协议版本、WSL 前置条件、网络/凭据限制和回滚；检查文档中的配置项与实现一致。
