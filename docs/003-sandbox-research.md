# `dsh-remote-exec` 分级授权与沙箱技术预研

日期：2026-11-20

状态：技术预研，不包含实现承诺；已按“后台自治、越界分级审核”方向修订

目标：为后续 OpenSpec 变更确定威胁模型、首选隔离方案、失败语义和验证范围。

## 摘要

当前 daemon 将云端传来的命令直接交给本机 `bash -lc`。`--work-root` 目前只限制请求的工作目录，不限制命令能读取、修改或连接的资源。云端 Superagent、模型输出、Issue/PR 内容和外部工具结果都可能影响命令；因此，只要执行端账户能访问个人 SSH 密钥、浏览器配置、Docker socket 或主机网络，这个远程执行通道就可能将提示词注入转化为主机级影响。

调研到的产品提供了互补的设计参考：

- **Grok Bot** 将云端执行放在每成员独立的托管 microVM；连接本机执行则作为单独能力，默认逐命令询问，并受团队策略上限约束。它强调执行位置隔离与操作审批分开管理。
- **Muse Code** 在本地 Shell 外围使用操作系统强制的文件系统和网络策略；沙箱不可用或无法证明有效时拒绝执行。其文档还明确保护项目内的 `.git`、`.muse` 和 `.agents` 写权限。
- **Codex** 把 sandbox 和 approval 分开：workspace 内常规读写和命令可在既定边界内直接继续；超出边界时才进入 `Ask for approval`，也可把符合条件的请求交给 `Approve for me` 自动审查。自动审查不扩大 sandbox 的文件或网络权限。

本预研采用“**后台自治、越界分级审核**”作为设计目标：事先授权的常规开发动作不逐条询问；只有超出当前设备、项目或任务授权的动作才触发 reviewer 或用户审批。这样比传统逐命令确认更顺畅，但仍由 OS sandbox 定义硬上限，避免把“少打扰”做成主机无限权限。授权可以覆盖 workspace 写入、常见构建/测试工具，以及开发者明确允许的网络端点；个人 home、SSH 凭据、主机控制 socket 和高影响设备能力则不因“批准我处理”而自动放开。

针对本仓库与 WSL，建议先实现**每条命令由专用沙箱进程执行、Linux `bubblewrap` 作为首选后端、沙箱能力预检失败时 fail closed**。开发者选择 `Approve for me` 后，reviewer 可静默批准授权范围内的可恢复工作；若风险高、上下文不足或请求需突破硬边界，则停下请求用户。网络使用事先批准的项目 profile，而不是每次访问都询问；未列入 profile 的目标由 reviewer 或用户处理。审批、OS enforcement、凭据代理和日志各自承担不同职责。

Bubblewrap 与 Muse 的本地隔离适合快速降低风险，但仍共享 WSL Linux 内核。若需要把恶意仓库代码、任意第三方脚本或浏览器内容作为强对手，下一阶段应评估 rootless 容器或 microVM；不要把 Bubblewrap 宣称为完整 VM 边界。

## 1. 现状与问题定义

根据本仓库 [架构说明](001-architecture.md)、[执行沙箱规范](../openspec/specs/execution-sandbox/spec.md) 和 daemon 实现，当前执行路径大致为：

```mermaid
flowchart LR
  A[云端 Agent / 模型] -->|Shell RPC + token| H[云端 hub]
  H -->|WebSocket| D[WSL daemon]
  D -->|bash -lc command| P[主机用户权限下的进程]
  P --> F[整个主机用户可读写的文件]
  P --> N[主机网络]
```

当前有连接 token、`work-root` 工作目录检查、Ticket 目录隔离和命令日志，但这些控制解决的问题不同：

| 现有能力 | 能解决 | 不能保证 |
| --- | --- | --- |
| WebSocket token | 未持有共享 token 的客户端不能建立连接 | 已连接云端发来的命令是否安全、命令可访问什么 |
| Ticket 独立 clone | 不同 Ticket 默认不共用工作目录 | 同一命令能否访问 clone 外的文件和网络 |
| `work-root` 检查 | 拒绝工作目录位于指定根目录之外的请求 | Bash 子进程不能读取/写入根目录以外路径 |
| 命令日志及常见格式脱敏 | 便于追查命令生命周期；遮盖已识别的凭据文本 | 完整审计、任意密钥识别、阻止命令读取凭据 |
| systemd/WSL 自启动 | 提高执行端可用性 | 服务权限收缩或进程隔离 |

所以首要缺口不是再增加一个路径字符串判断，而是为正常开发提供足够大的、可预先授权的工作区，同时让内核对工作区之外和高风险资源实施真实限制。用户不应为 profile 已允许的命令反复点击确认；策略不支持或边界失效时才停止执行并升级处理。

## 2. 外部设计对照

### 2.1 Grok Bot：执行位置隔离和审批分层

[Grok Bot 安全说明](https://docs.x.ai/grok-bot/security) 描述的默认云端执行使用每成员独立的托管 microVM；Bot 连接应用时 token 留在服务端连接器中，模型只接收工具结果。网络策略控制托管电脑可访问的域名，Auto Review 检查连接器上的高风险动作。

Grok Bot 对本机执行给了另一条独立控制：桌面应用可以让 Bot 在成员机器上运行命令、读写文件；默认是**逐命令审批**，审批卡展示具体命令；团队管理员可以设置上限，个人更严格的设置仍生效。官方建议没有特定本机需求时禁用本机执行。

可借鉴的点：

1. 把执行位置、网络访问和第三方工具调用作为分开的授权面。
2. 审批和网络策略分别控制不同的风险；有审批不能代替文件/网络隔离。
3. 连接器凭据留在服务端，模型看不到 token。
4. 多层策略取更严格值，不允许较低层配置放宽上层限制。

限制：Grok Bot 的公开安全页描述了 Cursor 托管 microVM 和本机执行策略，不能据此推定其本机进程也处在同等 microVM 隔离中。Grok Bot 的完整云端产品与本项目的自托管 WSL daemon 不是同一个部署模型。

### 2.2 Muse Code：OS 强制执行，未确认就拒绝

[Muse Code 权限与安全文档](https://dev.meta.ai/docs/muse-code/permissions) 将控制分为独立的 approval 和 sandbox 两层：前者决定何时需要人审批，后者由 OS 限制 Shell 的文件写入和网络访问。文档列出 macOS Seatbelt、Linux bundled bubblewrap 和 Windows Sandbox，并说明如果系统无法证明沙箱运行，Shell 命令就不会启动。

其默认写权限集中在当前 workspace 和临时目录，其他文件系统只读；workspace 内的 `.git`、`.muse`、`.agents` 仍只读。网络有受控代理模式和禁止网络模式。其[隔离执行示例](https://www.musemuse.dev/docs/cookbook/contained-execution) 展示了三类验证：工作区外写入失败、工作区内 `.git` 写入失败、未允许的外部连接失败；沙箱启动前会以实际拒绝操作来确认内核是否执行了策略，策略失效即拒绝运行。

可借鉴的点：

1. 把策略翻译成 OS 级限制，不依赖模型遵守提示词或 wrapper 检查。
2. 启动时检测工具链和内核能力；不要静默退化为普通 Bash。
3. 对 `.git` 等敏感子路径做比 workspace 更细的权限控制。
4. 将拒绝操作作为会话事件返回，明确区分沙箱拒绝和普通命令失败。

需要结合本项目调整：代码 Agent 经常需要提交变更。完全只读 `.git` 会挡住正常 Git 工作；更安全的折中是只允许写入**专属 Ticket clone** 内的 `.git`，不把用户当前工作仓库或全局 Git 配置挂进沙箱。

### 2.3 Codex：在已批准的工作区内自治，越界时再审核

Codex 的产品文档把沙箱与审批当作配合但独立的控制：沙箱允许工作区内的常规文件变更和命令继续运行；请求超出文件或网络边界时，审批才介入。[Ask for approval](https://developers.openai.com/codex/security) 面向需要用户逐次决策的越界请求；[Approve for me](https://developers.openai.com/api/docs/guides/agents-api/sessions/approvals) 把符合条件的请求交给 reviewer 判断是否符合用户意图。审查不会扩大环境的网络限制，也不改变已经设定的 sandbox。

远程工作流的官方说明还提到，审批范围可以是单次、当前 chat，或更广的范围；其建议是对熟悉、低风险动作使用较宽但仍有限的批准，对陌生命令或敏感项目使用单次批准或拒绝并要求解释。[来源](https://developers.openai.com/blog/mastering-codex-remote-for-engineering)

可借鉴的点：

1. 把“请求批准”和“让 reviewer 代审”作为两种交互路径，而不是让用户确认每个 Bash 命令。
2. 允许范围内的常规动作无提示完成；需要额外权限的动作才产生审批事件。
3. 自动审查只判断当前请求是否符合用户目标和既有授权，不得自行扩大 OS sandbox、网络或设备能力。
4. 授权范围可绑定单次、当前任务或当前项目/设备，并有到期和撤销机制。

### 2.4 Bubblewrap、容器与 microVM 的差异

[Bubblewrap 项目文档](https://github.com/containers/bubblewrap) 展示了 Linux namespace、只读/可写 bind mount、PID namespace、最小 `/dev`、新 `/proc`、临时文件系统和可选网络 namespace 等构件。它能在当前 WSL daemon 旁增加单进程隔离，改动面相对较小；但所有命令仍共享 WSL 内核。

[Docker Rootless 文档](https://docs.docker.com/engine/security/rootless/) 说明 daemon 和容器可以在 user namespace 下以非 root 用户运行，可为每个任务提供相对完整的文件系统视图和资源限制。容器的镜像和生命周期管理成本高于单进程 Bubblewrap，且要检查 WSL 上 rootless daemon、cgroup 和映射 UID 的可用情况。

Grok Bot 的每成员 microVM 提供更强的内核隔离和独立执行电脑模型，但在本机 WSL 场景中直接引入 microVM 通常部署代价最大。它更适合作为不可信代码、需要浏览器/GUI、或多用户隔离的后续方向。

## 3. 建议的威胁模型

### 保护对象

- WSL 和 Windows 主机文件；个人 SSH/云账号凭据；其他仓库和 Git 配置。
- Docker/Podman socket、systemd/D-Bus socket、浏览器状态和主机网络服务。
- 同一执行主机上其他 Ticket 的文件、进程和输出。

### 对手与风险来源

- 云端 Agent/服务被入侵，或模型从 Issue、网页、PR、日志中受到提示词注入。
- Agent 生成了恶意或错误 Shell 命令；仓库的构建脚本、依赖安装脚本本身具有任意代码执行能力。
- 恶意依赖尝试读取 SSH key、修改 shell 初始化文件、访问宿主 socket 或向外传输数据。
- 多个 Worker 并行操作同一 workspace，造成覆盖、竞态或错误的 Git 状态。

### 安全与体验目标

1. 命令只能看到显式挂载的文件系统；默认不能读取 daemon 用户的 home 和秘密文件。
2. 命令只能写入当前 Ticket 工作区、隔离的临时目录及经过显式批准的输出位置。
3. 在当前项目/设备 profile 已授权的读写和网络范围内，常规任务不逐条打断用户；超出授权才进入审核。
4. 命令不能控制 daemon、其他 Ticket、主机 Docker 服务或 WSL/Windows 控制接口。
5. 审批者只可在用户设定的授权上限内作决定；它不能取消 OS 限制或授予不可委派的能力。
6. 沙箱 helper 缺失、版本错误、预检失败、策略不能映射或进程启动失败时，命令不执行。
7. 每次执行可追溯到 Ticket、设备、策略版本、批准来源、批准范围、sandbox 实例、起止时间和退出状态；日常事件只进审计日志，不逐条通知用户。

本设计不承诺抵御 WSL/Linux 内核漏洞、管理员/root 主动绕过、宿主操作员直接访问文件，或云端与执行端同时被攻破。高对抗代码应该转入一次性 VM，而不是长期个人主机。

## 4. 设计原则：后台自治、越界分级审核

这里的“更开放”是**扩大明确授权的自动工作范围**，而不是取消技术边界。Agent 在用户选择的项目、设备和任务权限内，可以持续执行读写、构建、测试和预先允许的外部访问；审计日志静默记录过程，只在任务完成、需要人工决定或出现故障时通知用户。

需要分清三个独立问题：

- **Sandbox：** OS 实际允许进程访问哪些文件、网络和设备。它是硬上限。
- **Policy：** 用户为某项目、任务、设备和有效期预先授权哪些能力。
- **Review：** 当前动作是否符合这份授权；可自动通过、交给“帮我批准”审核者、请求用户，或拒绝。

自动审核不能凭模型判断直接改挂载、改网络策略或放开设备 API。若它批准了一个额外权限请求，授权服务必须把请求映射为用户事先允许委派的具体能力，并下发短时、限定范围的 grant；否则请求继续交给用户。

建议的审核等级：

| 等级 | 处理方式 | 典型动作 | 用户体验 |
| --- | --- | --- | --- |
| L0 预授权 | 按项目/设备 profile 直接执行 | 读取和搜索项目文件；在独立 Ticket clone 中编辑；运行测试、lint、构建；访问事先批准的包源 | 后台执行，只记审计；结束时汇总 |
| L1 委托审核 | `Approve for me` reviewer 按上下文评估；仅可批准委派上限内、可恢复的权限请求 | 为当前任务临时开放一个已列入委派规则的开发域名；申请访问用户显式共享的额外目录 | 审核静默；拒绝或不确定时才通知用户 |
| L2 用户批准 | 展示精确动作、设备、目标和影响，用户选择一次/本任务/项目范围 | 新网络目的地；项目范围外写入；读取敏感数据；重启本机服务；连接新设备 | 暂停相关动作，不阻塞其他无关后台任务 |
| L3 不可委派 | 策略拒绝，或需要现场/独立强认证后再执行 | 导出私钥；越过管理员策略；生产数据删除；刷写设备固件；控制有物理危险的执行器 | 不允许 reviewer 静默批准；必要时要求人到设备侧确认 |

授权范围应同时绑定 **动作、资源、设备、项目/任务、有效期和可撤销性**。审批卡可以提供“仅此一次”“仅本任务”“此项目在此设备上”等选项；不得把一次批准悄悄升级为长期的全机信任。

若审核请求被拒绝或超时，当前动作暂停或失败，但其他仍在授权范围内的工作继续。Agent 不应因为要完成任务而反复换命令、换设备或缩小安全策略来绕过拒绝。

例如用户在 WSL profile 下说“修复这个 Ticket，跑完测试后开 PR”：Ticket clone、项目文件读写、已授权的测试命令和 GitHub 目标都属于 L0，系统无需逐条通知；若依赖安装尝试访问尚未授权的域名，可由“帮我批准”在项目委托规则内审核；若要写入 Ticket 目录之外的个人文件，则停下来向用户展示具体路径和原因。任务完成后再发送一条结果摘要。手机或硬件设备采用同一审核概念，但动作来自各自声明的能力，而不是一律包装成 Bash。

## 5. 方案比较与建议

| 方案 | 隔离粒度 | 对 WSL 的适配预期 | 网络控制 | 资源限制 | 主要代价 |
| --- | --- | --- | --- | --- | --- |
| Bubblewrap 单命令 sandbox | 进程/命名空间，共享内核 | 较好，但必须在目标 WSL 内验证 userns、mount、PID、net namespace | `--unshare-net` 可默认断网；allowlist 需代理 | 需要 systemd/cgroup 或额外包装补齐 | 挂载清单维护、兼容性预检、共享内核风险 |
| Rootless 容器，每 Ticket 一个容器 | 容器与 user namespace，共享内核 | 中等；依赖 rootless runtime 和 WSL cgroup 支持 | Docker/Podman 网络策略或显式代理 | 有条件使用 cgroup 限制 CPU/内存/PID | 镜像、卷、网络和启动维护复杂；socket 自身要保护 |
| 每任务 microVM | 独立 guest kernel/VM | 低到中；本机生命周期与磁盘管理更复杂 | VM 网卡策略/代理 | VM vCPU、内存、磁盘限制明确 | 资源开销、启动延迟、工作区同步和结果回收 |

**建议分两阶段推进。** 第一阶段以 Bubblewrap 为默认 Linux 后端，在 WSL 预检通过后才运行命令；策略由 daemon 构造，不接受云端调用直接传入的任意 bwrap 参数。第二阶段将执行后端抽象为可替换接口，评估 rootless 容器或远程 microVM，用于强隔离任务。若 WSL 不具备所需内核能力，第一阶段也必须拒绝执行或明确切到另一个隔离后端，不能退回裸 Bash。

## 6. 建议的第一阶段设计

### 6.1 策略模型

为云端 Shell 请求增加经过 schema 校验的**授权 profile ID**，daemon 只接受本机已配置的能力集合，不接受调用者自行拼装 mount 参数。常规开发 profile 要能支持无人值守地完成项目内工作；高风险资源单独登记和审核。

| Profile | 默认授权 | 示例 |
| --- | --- | --- |
| `project-autonomous` | Ticket 工作区读写、常规本地命令、测试/构建、项目已批准的开发网络目标 | 日常编程，无逐命令审批；这是个人开发推荐的默认 profile |
| `reviewer-delegated` | `project-autonomous` 加上用户预先标注为可委派的路径、域名和非破坏性操作 | “帮我批准”审核者可在明确上限内批准短时 grant |
| `ask-user` | 继承项目 profile；对未预授权的可解释请求停下来询问 | 请求新目录、网络目的地或设备能力 |
| `untrusted-project` | 独立临时工作区和更严格执行后端；默认阻止访问个人环境 | 首次运行陌生仓库或来源不明脚本 |

权限按“管理员/设备硬上限 → 用户委托范围 → 项目 profile → Ticket grant”解析。项目 profile 可以主动授予日常开发所需的较宽能力，但不能覆盖设备策略拒绝的资源。Approval 决定请求如何审核，sandbox 则确保已批准动作也只能在 OS 实际授予的范围内运行。

批准模式建议包括：

- **Ask for approval：** reviewer 为 `user`；只有请求突破现有 grant 时才暂停，并展示命令、影响、设备和目标资源。
- **Approve for me：** reviewer 对符合支持条件的 L1 请求静默批准或拒绝；证据不足、风险较高、涉及敏感数据或超过委托上限时转给用户。
- **持续授权：** “本任务/本项目/本设备”是有范围和有效期的能力 grant，不是对命令文本的永久 allowlist。grant 变化后，daemon 需要重算实际 sandbox policy。
- **Full access：** 不作为普通个人开发默认项；即使提供，也应作为单独的高信任设备 profile，并明确标出此时失去哪些 OS 限制。

### 6.2 文件系统边界

- 以最小挂载清单组装 rootfs：运行 Bash 和工具所需的 `/usr`、必要的库和系统配置只读挂载；新建 `/proc`、最小 `/dev` 和隔离 `/tmp`。
- 只将当前 Ticket clone 挂载为可写 workspace。不要把 daemon 用户的整个 `$HOME`、`~/.ssh`、`~/.config`、Windows `/mnt/c`、Docker socket、D-Bus socket 或整个 `/run` 暴露给命令。
- 未挂载路径应不存在或不可达；对敏感目录采用“不挂载”优先于“挂载后只读”。只读仍能泄漏机密。
- Ticket clone 内的 `.git` 是否可写由 profile 决定。需要提交代码时只使用一次性/独立 clone；禁止映射宿主个人工作树的 `.git`。
- 处理符号链接、目录遍历和 workspace 解析时使用真实路径及文件描述符语义；沙箱边界最终以挂载 namespace 为准，不能只依赖 daemon 的字符串前缀判断。

### 6.3 网络边界

- 个人项目的 `project-autonomous` profile 可预先允许开发者常用的 Git 主机、包 registry 和测试服务；已允许目标无需每次确认。
- 新目标可进入 L1 reviewer 判断，或由用户选择一次、本任务、项目持续授权；profile 的管理员硬上限仍限制目的地和协议。
- 实际执行通过受控 egress proxy 或隔离 network namespace 加代理实现，支持按域名、端口、协议设置限额和审计。
- 不把主机网络直接共享给 sandbox，不允许访问宿主 localhost、云 metadata 地址、内网管理网段或其他 Ticket 的本地服务。
- Bubblewrap 自带的隔离网络 namespace 主要支持“断网”模式；域名 allowlist 应由独立代理实现，不能每次联网都弹出人工审批，也不能误把 `--unshare-net` 描述成域名 allowlist。

### 6.4 环境变量与凭据

- 启动子进程前清空继承环境，只显式传入 `PATH`、locale、必要的工具变量和当前 Ticket 的非敏感元数据。
- 不挂载宿主 Git credential helper 配置、SSH agent socket、云 CLI 凭据和用户级配置目录。
- 首版如需访问私有 GitHub 仓库，应区分“谁批准了访问”和“真实凭据在哪里”。可预先批准只读 clone 等低风险操作，但长期 token 不得注入模型可见的 Shell 环境。
- 后续 credential proxy 提供按仓库、Ticket、操作和过期时间绑定的短期凭据；真实 token 留在代理，不进入模型上下文和 sandbox 环境。

### 6.5 进程、资源与生命周期

- Bubblewrap 使用独立 PID namespace、`--die-with-parent` 或等价生命周期管理；超时、取消和 daemon 断开时终止整个 sandbox 进程树。
- 限制 wall-clock timeout、最大输出、最大进程数、CPU/内存和临时磁盘；若 WSL 当前不能可靠实施 cgroup 限额，明确记录限制缺失，不假报成功。
- 为每个 Ticket 建立独立锁，防止同一工作区的并发写命令；独立 Ticket 可并行，但受全局资源上限约束。
- 沙箱退出后清理临时挂载和临时凭据；Ticket clone 的保留与回收由单独生命周期策略管理。

### 6.6 执行设备与能力目录

未来的执行端可能是 WSL 开发机、手机、树莓派或带执行器的硬件。不能只用一个 `machine trust` 布尔值代表权限，应由 daemon/设备适配器声明可被调用的**类型化能力**，例如：

| 设备能力 | 常见风险 | 建议默认行为 |
| --- | --- | --- |
| `workspace.read/write` | 影响该设备上的项目文件 | project profile 内可后台执行，限定 repo/Ticket |
| `network.connect` | 数据外传、访问内网服务 | 项目域名列表可预授权；新目标交 reviewer/user |
| `screen.capture` / `camera.read` | 可能暴露私人或现场信息 | 只在明确任务范围和有效期内授权；敏感环境需每任务确认 |
| `location.read` / `sensor.read` | 个人位置或环境隐私 | 用户明确授权后按任务读取，日志不保存原始数据 |
| `device.install` / `firmware.flash` | 持久改变设备状态、可能导致不可用 | L2 用户确认；写入前校验目标设备与镜像摘要 |
| `actuator.control` / GPIO / 电机动作 | 可能产生物理伤害或设备损坏 | 默认 L3；需现场安全互锁或设备端二次确认，通用 reviewer 不得批准 |

grant 必须绑定 `deviceId + capability + resource + task + expiry`，设备重新配对、能力清单变化或 grant 过期时重新评估。只提供传感器 API 的手机适配器不应因为 daemon 通用协议支持 Shell 就自动获得 Shell。设备离线时，低风险幂等任务可以排队等待；执行时 grant 已过期或设备指纹/能力变化则停下来复核，不能把待执行权限长期缓存。

### 6.7 预检与 fail-closed

启动前固定并检查 helper 的绝对路径、版本、所有者和权限；用实际文件写入和网络探针确认策略确实被内核实施。预检验证的是“批准范围内可用、批准范围外不可用”，而不是把一切外部操作都拒绝。至少确认：

1. Ticket workspace 内文件读写和项目允许的 Git 操作成功；workspace 外未授权写入失败。
2. 未授权的 SSH 私钥、daemon 配置和 Windows 挂载目录不可读取；明确授权的用户目录按授权路径可用。
3. 已批准网络域名可访问；未授权域名、宿主 localhost 和 metadata 不可达。
4. 沙箱内无法访问未授权的 daemon 控制 socket、Docker socket 和其他 Ticket 文件。
5. 沙箱父进程退出、超时或取消后，全部后代进程退出。
6. 预授权操作不产生人工确认；超出授权的请求进入正确的 reviewer/user 队列。

任何探针验证边界失效、helper 版本变化、namespace 不可用或策略无法完整表达时，返回结构化 `sandbox-unavailable` 错误并记录原因；不提示模型“临时关闭沙箱后重试”。此 fail-closed 规则只针对 enforcement 失效，不能被误读为所有正常命令都需要人工批准。

## 7. 测试和验收要求

每条策略至少有允许用例和拒绝用例；测试应在真实 WSL2/Linux 内核上运行，不能只 stub `spawn` 或 mock 沙箱 helper。

| 类别 | 关键验收 |
| --- | --- |
| 文件隔离 | workspace 写成功；`$HOME`、`/etc`、宿主 Windows 盘写入失败；SSH key 不可读 |
| workspace 子路径 | symlink 指向 workspace 外时不能逃逸；保护路径如 daemon socket 不可见 |
| 网络 | 项目已授权 host/port/protocol 可用；未授权公网、宿主 localhost 和 metadata 拒绝；获准目标不触发重复审批 |
| 执行可靠性 | helper 缺失/坏版本/预检失败时 Bash 没有启动；错误可区分 sandbox denial 和普通退出 |
| 进程生命周期 | timeout、abort、WebSocket 断开和 daemon stop 后无残留子进程 |
| 多任务隔离 | Ticket A 不能读写 Ticket B；并发任务不共享 HOME、临时凭据或 `.git` 状态 |
| 凭据与审计 | 子进程环境不继承敏感变量；审计记录策略 ID、Ticket、结果与耗时，不记录真实 secret |
| 审核体验 | L0 命令不发批准提示；L1 reviewer 在授权上限内可静默批准，模糊/高风险请求转用户；用户批准精确绑定 grant |
| 回归兼容 | 常规构建/测试工作区可用；项目自治 profile 正常后台工作；未授权能力触发审批或明确拒绝 |
| 设备能力 | phone、传感器和硬件设备只开放声明的能力；物理高影响动作不能被通用 Shell 授权绕过 |

测试审计要覆盖命令输出和日志：即使命令返回密钥值，也不能把秘密原文复制到模型上下文或普通 journal。当前的命令文本正则脱敏只能算日志降噪措施，不能作为验收凭据的安全保证。

## 8. OpenSpec 拆分建议

建议用一个父变更和可独立验证的子任务推进，让分级审批和真实 enforcement 一起设计，避免 approval 先行而缺少安全上限：

1. **`execution-policy`：** 定义项目/设备能力、L0–L3 等级、授权生命周期和“上层 cap、下层不能放宽”的策略合并。
2. **approval reviewer：** 实现 `Ask for approval` 和 `Approve for me`；L1 reviewer 只处理用户显式委托的、可恢复动作；审批 grant 绑定任务、设备、资源、操作和有效期。
3. **`execution-sandbox` 第一版：** Bubblewrap 项目自治 profile、最小必要挂载、预授权网络代理、启动预检、fail-closed、结构化拒绝错误和 WSL2 集成测试。
4. **daemon lifecycle：** 进程树回收、Ticket 锁、资源上限、临时目录清理与服务日志事件；通知用户只用于任务完成、等待决定和故障。
5. **`credential-proxy`：** 短期、按 Ticket/仓库/操作范围授权的 Git 与服务凭据代理。
6. **设备 capability registry：** 描述 phone、桌面机、开发板和硬件设备可提供的文件、网络、传感器、显示和执行器能力；无通用 Shell 的设备仅接受类型化操作。
7. **第二执行后端评估：** 对需要运行不可信仓库代码、GUI 或设备控制的任务，比较 rootless 容器和每任务 microVM。

实现顺序上，先定义 policy/grant 数据模型和命令前审核点，再将 grant 编译成 OS sandbox；但必须在同一发布目标里完成 enforcement 和审核路径。不要先上一个“Approve for me”按钮而没有硬上限，也不要把 `sandboxMode` 配置项本身误当成隔离已生效。

## 9. 结论

本系统的默认体验应是：**授权范围内 Agent 在后台完成工作，不要求用户逐项确认；只有越界、超出委托上限或发生故障时才打断用户。** 这与 DSH 的后台持续协作目标相符，也能覆盖未来手机和硬件执行设备，而不是把每个设备都当作只会运行 Bash 的主机。

最值得借鉴的是 Codex 的“Ask for approval / Approve for me”审核分流和独立 sandbox 权限边界、Muse Code 的 **OS enforcement + live preflight + fail closed**，以及 Grok Bot 的执行位置隔离和团队策略上限。对当前 WSL daemon，Bubblewrap 是改造成本较低的首个验证对象；但它只在实际 WSL 内核探针通过时可用，并且仍共享内核。

第一阶段完成标准应同时满足：常规 Ticket 开发任务可在项目 profile 内无感运行；reviewer 可静默处理被明确委托的可恢复请求；用户只在需要扩大授权时收到可解释的审批卡；攻击性命令仍无法读取未授权凭据、访问 Docker socket、写入其他 Ticket 或连接未授权网络。策略执行若不可靠，daemon 拒绝启动该动作，并报告给后台任务状态机，而不是把整个系统默认改成频繁弹窗。

## 参考资料

- [Grok Bot Security](https://docs.x.ai/grok-bot/security) — 托管 microVM、连接器凭据、网络策略和本机执行审批。
- [Muse Code Permissions and Safety](https://dev.meta.ai/docs/muse-code/permissions) — OS 级沙箱、审批分层、文件系统和网络策略、fail-closed。
- [Muse Code Contained Execution](https://www.musemuse.dev/docs/cookbook/contained-execution) — live probe 与读写、`.git`、网络拒绝演示。
- [Codex Security and sandboxing](https://developers.openai.com/codex/security) — sandbox 与审批边界，以及 Ask for approval / Approve for me。
- [Codex Automatic Review](https://developers.openai.com/api/docs/guides/agents-api/sessions/approvals) — reviewer 的决策范围、网络限制独立保留和审核模式。
- [Codex Remote approvals](https://developers.openai.com/blog/mastering-codex-remote-for-engineering) — 单次、当前 chat 和更广授权范围的使用建议。
- [Bubblewrap](https://github.com/containers/bubblewrap) — Linux namespace 与 bind mount 原语。
- [Docker Rootless Mode](https://docs.docker.com/engine/security/rootless/) — rootless 容器执行与 user namespace。
- 本仓库：[001 Architecture](001-architecture.md)、[execution-sandbox spec](../openspec/specs/execution-sandbox/spec.md)、[execution-policy spec](../openspec/specs/execution-policy/spec.md)、[credential-proxy spec](../openspec/specs/credential-proxy/spec.md)。
