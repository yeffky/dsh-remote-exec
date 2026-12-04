# 001 Architecture

本文说明本插件替换了哪个 seam、为什么，以及它建立的信任边界。

## 一、为什么替换 `ctx.shell` 而不是 `ctx.subprocess`

DSH 把进程能力拆成两个 seam：

| seam | 抽象方法数 | 消费者 |
| --- | --- | --- |
| `ctx.subprocess` | 5 | setup 探测、会话恢复、`dsh-bash-local` |
| `ctx.shell` | 2 | 只有 `tool-bash` |

`dsh-bash-local` 的实现路径是 `ShellExecutor → ctx.subprocess`。因此替换任一 seam
都能让 bash 变远程，但影响的消费者数量差别很大。

原型阶段两种都试过，实测差异如下：

| 替换对象 | setup 探测 | 会话恢复 | bash 执行 |
| --- | --- | --- | --- |
| `ctx.subprocess` | ❌ 跑到执行主机，找不到 `gh` / `lark-cli` | ❌ 在 `dsh-agent-preset-registry` 内抛 `Cannot read properties of undefined (reading 'parent')` | ✅ |
| `ctx.shell` | ✅ 留在云端 | ✅ 留在云端 | ✅ |

第一条的失败原因很直接：setup 探测的是**云端**那份 CLI 凭据，跑到执行主机上
自然找不到。第二条是 DSH 内部的 fiber 树假设，属于控制面的实现细节。

结论：**控制面留在云端，数据面（执行）下沉到执行主机。** `ctx.shell` 正好是
这条分界线。

## 二、模块划分

```
src/
├── cloud/                 云端（agent loop 所在机器）
│   ├── plugin-hub.ts      连接服务，注册 ctx.remoteExecHub
│   ├── plugin-shell.ts    注册 ctx.shell 的远程实现
│   ├── hub.ts             WebSocket server、Peer、事件分发
│   └── shell-remote.ts    RemoteShellExecutor：seam 的具体实现
├── daemon/daemon.ts       执行主机上的 Shell 与 typed operation 路由
├── daemon/capability-registry.ts  本机 provider 注册、快照与受限调用
└── shared/                两端共用的 RPC 和 capability 类型
```

协议 v5 的 `hostRole` 用设备凭据固定，缺省为 `shell` 以兼容已部署 daemon。
`typed` 与 `mobile` 宿主不报告 Shell 沙箱或 `workRoot`，也不能接收 Shell RPC；
它们仍可通过 Hub 暴露经过注册、授权的 typed operation。Windows 桌面 Agent
属于 `typed`，Android App 属于 `mobile`。

### 为什么 hub 是独立 service

`worker preset` 运行在 cordis 的 `isolate` 作用域内，看不到主 Context 上的普通
服务。原型用 `globalThis` 单例绕开了这个限制，但那绕过了 cordis 的生命周期：
多实例、卸载、测试都会出问题。

现在把连接拆成独立条目 `dsh-remote-exec/hub`，由它注册 `ctx.remoteExecHub`；
shell 插件通过 `inject: ['remoteExecHub']` 依赖它。缺少 hub 时条目保持 pending，
而不是自行监听端口。

代价是部署时多一条配置；收益是连接有明确的所有者，可被单独卸载。

## 三、信任边界

```
┌─ 高信任（云端）──────────────────────┐
│  Agent Loop                          │
│  ├─ 模型、Policy、Ticket、会话状态    │
│  ├─ 提供商凭据（当前仍在此）          │
│  └─ 远程 seam、授权与审计              │
└──────────────┬───────────────────────┘
               │ WebSocket（执行主机主动外连）
               │ 设备专属 bearer token 鉴权
┌──────────────▼───────────────────────┐
│  执行主机（较低信任）                 │
│  ├─ daemon：执行 Shell 或已注册 operation │
│  ├─ 工作目录（work-root）             │
│  └─ 操作者的真实环境                  │
└──────────────────────────────────────┘
```

### 这个边界的假设

**当前实现假设云端可信、执行主机上的命令不可信。** 这不同于 Grok Bot
（它假设执行主机就是用户本人），理由是执行主机上运行的是**可能被提示词注入
影响的命令**。

super-agent 原文第 8.4 节把两条风险列为开放问题：

1. 云端被攻破 → 其连接的全部设备面临被控制
2. 端侧凭据进入模型上下文 → 正常执行中就会泄露

本插件增加了设备专属凭据、云端授权和 daemon 本地限制，但仍假设云端本身可信；每个 Windows/MCP/硬件 provider 也必须实现自己的最小权限。当前控制与残余风险如下：

| 风险 | 现状 | 对应变更 |
| --- | --- | --- |
| 云端被攻破后驱动执行主机 | 每台设备有独立凭据；typed operation 还受 task/project capability grant 与本机 operation 限制约束 | 云端仍是授权决策者；仍需逐个审核 provider 的本机权限 |
| 端侧持有真实凭据 | 凭据仍在执行主机的 git 配置里 | `credential-proxy` |
| 命令可读写工作目录外的文件 | Bubblewrap 将可写主机挂载限制在 work-root；沙箱不可用时 Shell 拒绝运行 | 宿主用户和本地 daemon 外围服务仍需正确配置 |
| 命令可访问任意网络 | 默认关闭网络；HTTPS 经过云端和 daemon 双 allowlist 及 Shell grant | 内网访问必须由运维明确配置 |

### `sandboxMode` 声明的真实含义

`plugin-shell.ts` 始终向 DSH 报告 `sandboxMode: 'workspace-write'`，使离线时也能
组合权限预设。这个值不表示设备在线。每次 Shell 执行仍要求 Hub 返回已认证、协议
就绪且报告 Bubblewrap 可用的 daemon；缺少这样的设备时请求失败，不会在云端本地执行。
daemon 的 Bubblewrap 沙箱把可写主机挂载限制在配置的 `work-root`，网络默认关闭。

## 四、失败语义

| 情况 | 行为 |
| --- | --- |
| 没有执行主机连接 | `execute()` 立即抛错，**不**回退本地 |
| 命令执行中连接断开 | `done` 以错误收敛，已收到的输出仍可读 |
| 云端重启 | daemon 自动重连；云端侧在跑的命令状态丢失 |
| 超时 | daemon 杀进程树；结果 `timedOut: true` |
| 调用方 abort | 同上；结果 `aborted: true` |
| 命令有副作用 | **不自动重试**，重试会重复副作用 |

「不回退本地」是刻意的：静默回退会让调用方以为命令在目标环境执行，实际却
跑在别处，这种错误比直接失败危险得多。

## Ticket 工作区映射

Superagent worker 的 Shell 请求可从现有上下文解析出仓库标识和 Ticket id 时，
云端改用 `workspaceExec` RPC，并以 Ticket id 作为远程目录标识。插件从 Superagent
现有 GitHub Source binding 读取仓库，并从 DSH 自动提供的
`DSH_SESSION_ID=worker-<ticket-id>` 解析 Ticket id；显式环境字段仍优先。
独立部署可通过 `workspaceRepository` 设置备用仓库。
插件不把云端的
`DSH_SUPERAGENT_DIR` 绝对路径发给 daemon；daemon 在自己的 `workRoot` 下创建
该 Ticket 目录，并用本机 `--prepare` 命令把对应 GitHub 仓库检出到这里。

daemon 只把仓库、Ticket、短名和 PR ref 等 allowlist 字段传给准备命令。准备
完成后，每条命令都会核对 GitHub `origin` 是否匹配配置的仓库，并把远程
`DSH_SUPERAGENT_DIR` 改写为 daemon 上的 Ticket 路径。缺少 `--prepare`、检出
失败或 origin 不匹配时，命令会失败，不会在空目录或插件仓库中继续。

普通 Shell Session 没有显式 workspace metadata 或 Worker Session id 时，保留原有 `cwd` 与
相对目录映射行为；严格模式则拒绝执行。旧 daemon 不认识 `workspaceExec`，会以 unknown method 拒绝，
不会把 Ticket id 当普通目录执行。

每个 Ticket 都会独立 clone；daemon 不会自动清理已结束 Ticket 的目录。当前
`workRoot` 检查只约束命令的当前目录，不是 OS 文件系统沙箱；命令仍以 daemon
用户权限运行，可以访问其他可读写路径。

## 五、输出传输

daemon 按 64 KiB 分块推送，每块带整流的字节偏移。云端保留每个流最近 2 MiB，
超出后旧块被丢弃并在读取时标记 `lossy`。

两个读取接口方向不同：

- `readOutput()`：**消费式**游标，把 stdout 与 stderr 增量合成一个 delta，
  受 `stdoutMaxBytes` 限制
- `observed.stdout/stderr`：**非消费式**，按 `readFrom(fromByte)` 独立读取，
  不偷走 `readOutput` 的字节

这与 `dsh-subprocess-local` 的 collect 语义一致，也是
`shell-remote.ts` 里最容易写错的部分——`result()` 必须在 settle 之后才读取
超时/中止标志，否则会拿到调用时刻的旧快照。

## 六、能力发现与 typed invocation

daemon 注册本机可信 provider，并通过无副作用探针生成限长、带 digest 的能力
snapshot。Hub 保存在线设备快照，Worker 可以按 provider/capability 读取一个
manifest。typed invocation 经设备、task/project、capability、snapshot、operation
版本和资源上限校验后，走该设备的认证 WebSocket；daemon 再检查本地注册和 operation
限制。进度、取消和终态都通过 invocation ID 关联。有限的幂等结果缓存在 daemon
内存中；daemon 重启后不提供持久的 exactly-once 保证。能力发现本身不授权。

通用能力调用不接受 Shell 命令、PowerShell、脚本或原始 MCP method。Shell 仍通过
`ctx.shell` 以及原有 `shellExec`/`workspaceExec` 路径运行。当前示例
`environment.info/system.describe` 只读平台和 sandbox 状态。`local` approval
operation 在 daemon 没有本地确认 adapter 时拒绝执行。

## 七、未实现

- `spawnTerminal`：终端仿真，超出当前范围
- 多设备调度：`hub.peer()` 只取第一台可用设备
- Windows MCP daemon、剪映 desktop bridge、手机 daemon/app、Artifact Store 和硬件 provider 尚未实现
- 文件系统远程化：`ctx.fs` 仍指向云端，因此执行主机上的文件对 Executor
  不可见 —— 这是当前最大的功能缺口
- **daemon Git 凭据仍在执行主机**：`--prepare` 的 clone 使用执行主机已有的 Git
  credential helper。凭据代理尚未实现前，不要把 PAT 写进 prepare 命令或环境。
- **Ticket clone 不自动回收**：已结束 Ticket 的目录留在 `--work-root`，需要运维侧
  定期清理。
- 压缩：输出量大时未压缩
