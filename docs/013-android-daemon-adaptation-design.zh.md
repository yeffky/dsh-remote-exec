# Android daemon 适配设计方案

## 摘要

Android 端采用“App 宿主 + 受限设备 provider”设计，不把手机实现成可以运行任意 Shell 的 daemon。App 复用 `dsh-remote-exec` 的设备身份、授权和审计。Hub 持久化待处理任务，通过 UnifiedPush 向 ntfy Android 分发器发送加密提醒；分发器在 App 未打开时维持后台连接，收到事件后唤醒 DSH App 发出系统通知。用户点开通知后，App 通过 HTTPS 重新鉴权、领取任务并执行授权允许的操作。

第一期只实现 artifact 接收、图片预览、任务通知和本地确认。开发机负责构建与生成文件，手机负责接收、校验、展示和用户确认。APK 安装、打开外部 App、相册访问等动作必须由手机用户现场确认。经过授权的低风险接收任务可在 App 打开后自动领取；本地确认级别的操作仍须用户逐项确认。

## 1. 适配边界

Android App SHALL 复用：

- 设备专属身份和出站 TLS HTTPS；
- 协议 v5 的能力摘要、manifest、授权 revision、progress、result 和 cancel 语义；
- Hub 的设备目录、project/task grant、审计和 fail-closed 状态；
- capability adapter 的输入输出、幂等和资源限制模型。

Android App SHALL 自己实现：

- Android Keystore 中的设备凭据；
- UnifiedPush connector、通知接收器、Worker、下载用 Foreground Service 和系统任务的生命周期协调；
- artifact 下载、断点恢复、校验、加密存储和清理；
- Android 权限、通知、安装确认和系统回收后的恢复。

手机不提供 Shell、远程终端、任意文件浏览、静默安装或云端直接读取私有数据。

## 2. 运行形态

### 2.1 连接与提醒状态

| 模式 | 适用场景 | 云端状态 |
| --- | --- | --- |
| 前台 HTTPS 会话 | 用户打开 App、刷新 inbox、领取交付、查看进度 | 请求期间 `online` |
| UnifiedPush 分发器连接 | ntfy Android 在后台接收 Hub 发来的 Web Push，并将消息分发给 DSH App | 只表示提醒通道可尝试送达；不代表 DSH App 在线 |
| 下载 Foreground Service | App 已领取长时间下载后由用户可见地执行传输 | `online/degraded`，显示可取消的下载通知 |
| WorkManager/系统调度 | 已领取任务的有限恢复或状态同步 | `suspended` 或短暂 `online` |

DSH App 自身不维持无限期 WebSocket。自托管、无 FCM 的 ntfy 分发器通过自己的前台服务维持连接，因此需要常驻连接通知；小米后台策略、Doze、网络中断和用户强行停止仍可能导致提醒延迟或丢失。设备状态必须允许 `offline`、`suspended` 和 `waiting-for-user`。Android 12 起后台启动前台服务受限，具体类型和用户可见通知需符合目标 SDK 要求。[Android 后台执行限制](https://developer.android.com/about/versions/oreo/background)、[Foreground Service](https://developer.android.com/develop/background-work/services/fgs)、[后台启动限制](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start)、[Foreground Service 类型](https://developer.android.com/develop/background-work/services/fgs/service-types)

### 2.2 App 组件

```
Android App
├── DeviceRegistration
├── UnifiedPushConnector
│   ├── distributor discovery and registration
│   ├── endpoint/key refresh and revocation
│   └── encrypted message receiver
├── NotificationRouter
│   ├── local notification channel and deep links
│   └── delivery reference deduplication
├── PendingTaskInbox
│   ├── authenticated HTTPS fetch/claim
│   └── task deduplication and expiry
├── ArtifactProvider
│   ├── download worker
│   ├── hash/size/MIME verifier
│   └── private storage manager
├── PreviewProvider
├── LocalConfirmationProvider
└── notification/history UI
```

云端 invocation 不能直接启动任意 Activity 或服务。UnifiedPush 只唤醒 DSH App 的接收器并产生本地通知；payload 只携带不可执行的提醒类型和不透明交付引用。接收器不得领取任务、下载 artifact、启动安装器或执行 operation。用户点开通知后，App 通过 Hub 获取 inbox，并重新检查授权、能力快照、有效期和本地权限。

## 3. 能力模型

第一期建议注册：

| capability | operation 示例 | ready 条件 |
| --- | --- | --- |
| `mobile.environment` | `device.describe` | App 已注册、版本兼容 |
| `artifact.receive` | `artifact.download` | 存储空间、网络和下载会话可用 |
| `image.preview` | `image.open` | MIME、大小和预览策略通过 |
| `apk.install` | `install.request` | 仅表示存在本地确认入口，不表示静默安装 |
| `notification` | `notification.show` | 通知权限已授予 |

能力摘要只报告平台、App 版本、可用存储区间、网络状态、operation ID 和健康状态。不得报告其他 App 的私有路径、联系人、相册清单或设备令牌。

### 3.1 交付状态

交付任务至少区分 `queued`、`push-submitted`、`claimed`、`downloading`、`verified`、`stored`、`waiting-for-user`、`expired`、`cancelled` 和 `failed`。`push-submitted` 只记录通知服务接受了请求，不代表手机已显示通知；只有 App 认证领取后才进入 `claimed`，只有文件完整校验并落盘后才进入 `stored`。

## 4. 注册、推送与认证

1. 用户在 App 中发起注册，展示一次性注册码或深链接。
2. 云端确认设备绑定和显示名称，签发独立 device credential。
3. App 将凭据写入 Android Keystore，普通日志只记录 device ID 的非敏感引用。
4. App 通过 HTTPS 连接 Hub，发送 App 版本、平台和能力摘要；同时向已选择的 UnifiedPush distributor 注册。
5. App 将 distributor 返回的 endpoint、Web Push public key 和 auth secret 上传 Hub。Hub 将其与 deviceId 绑定并加密保存，与设备凭据分开管理。
6. Endpoint 轮换时原子替换并撤销旧注册；设备注销时撤销设备凭据、全部 UnifiedPush 注册和待处理下载会话。

App 前台请求先重新认证，再获取最新 snapshot 和有效待处理任务。Hub 使用 RFC 8291 加密向 UnifiedPush endpoint 发送提醒。endpoint 失效、分发器离线或通知被关闭，都不能代替 App 的任务领取回执；旧下载会话、旧授权 revision 和旧 snapshot 不得自动续用。

### 4.1 UnifiedPush 与 ntfy

- DSH App 实现 UnifiedPush connector；第一期选择 ntfy Android 作为 distributor，并将 ntfy server 自托管在可从手机访问的 HTTPS 地址。Hub 通过 Web Push RFC 发送到 App 注册得到的 endpoint。Hub 仅允许配置的 distributor host，拒绝 HTTP、重定向和未授权的内网/回环/链路本地地址；每次发送前重新解析并检查目标 IP。私有 VPN 地址必须由部署显式 allow-list，避免把 registration endpoint 当成 SSRF 输入。
- 该路线不依赖小米 MiPush、Google FCM 或小米商店权限；不需要 MiPush AAR、AppId、AppKey 和 AppSecret。必须使用 ntfy Android 的 F-Droid 构建；Google Play 构建使用 FCM。用户还需在手机安装 ntfy distributor 并允许其后台运行。[ntfy 隐私说明](https://github.com/binwiederhier/ntfy/blob/main/docs/privacy.md)
- ntfy 自托管且不用 FCM 时，通过前台服务保持连接，Android 会显示持续的连接通知。需要在小米系统中允许后台联网/自启动并解除电池优化；这仍是最佳努力提醒，Doze、OEM 清理、断网和强制停止都可能使它中断。[ntfy FCM 配置](https://github.com/binwiederhier/ntfy/blob/main/docs/config.md#firebase-fcm)
- UnifiedPush connector 还允许未来替换 NextPush 或其他兼容 distributor；第一阶段只对 ntfy 做真机验收，避免把“协议兼容”误写成所有分发器均已验证。[UnifiedPush 分发器](https://back.unifiedpush.org/users/distributors/)
- 没有 distributor、通知关闭或服务暂时不可用时，Hub 保留未过期任务；App 前台打开后仍能读取 inbox。Hub 不根据推送提交结果把设备标为在线或把 artifact 标为已送达。

### 4.2 推送触发和领取时序

1. Router/Worker 选定已注册设备后，Hub 创建带 `taskId`、目标 device、授权 revision、过期时间和 artifact 引用的待处理记录；即使设备离线，也不丢弃有效任务。
2. Hub 的通知调度器按用户通知设置、任务优先级和合并策略生成最小 payload，通过 RFC 8291 加密后发送至当前 UnifiedPush endpoint。payload 只含不可执行的通知类别和不透明交付引用，不含 invocation 输入、下载 URL、长期凭据或 artifact 内容。
3. ntfy distributor 收到消息后通过 UnifiedPush IPC 交给 DSH App；接收器只显示 Android 本地通知并做去重，不执行任务、不启动安装器、不自动弹出 Activity。
4. 用户点通知后打开 App；App 通过 HTTPS 认证设备并请求待处理列表。Hub 重新校验设备绑定、授权 revision、能力 snapshot、任务有效期、撤销状态和 artifact 会话。
5. App 使用幂等 `taskId` 领取有效任务。授权允许的 R1 接收可自动开始并显示进度；R2/R3 操作进入本地确认流程。过期、已撤销、已取消或已领取的重复通知只刷新列表，不重复执行。
6. App 回报领取、下载、校验、保存、等待确认和终态；只有完整校验并持久化后才报告 `stored`。用户未打开 App 时任务维持 `queued/waiting-for-device`，不会被当成已送达。

通知可以合并同一设备的多项低优先级待办，避免逐个打扰；需要现场确认的任务应保留单独的摘要和确认入口。锁屏文案默认不暴露文件名、项目名或敏感任务内容。

```mermaid
sequenceDiagram
    participant R as Router/Worker
    participant H as Hub
    participant N as ntfy Distributor/Server
    participant U as 用户
    participant A as Android App
    participant S as Artifact Store

    R->>H: 创建目标设备交付任务
    H->>H: 持久化 taskId、授权 revision、TTL 和 artifact 引用
    H->>N: RFC 8291 加密提醒
    N-->>A: UnifiedPush IPC
    A->>A: 接收器显示本地通知
    Note over A,N: ntfy 维持 FCM-free 后台连接；payload 不带命令或下载凭据
    U->>A: 点击通知并打开 App
    A->>H: HTTPS 认证并拉取待办
    H->>H: 重验设备、授权、snapshot、TTL 和取消状态
    H-->>A: 返回有效任务和短期下载会话
    A->>S: 下载 artifact
    A->>A: 校验大小、MIME、SHA-256 并落盘
    A->>H: 回报 stored 或结构化失败
```

## 5. Artifact 接收

### 5.1 下载会话

Hub 的待办只保存 artifact 引用，不保存可长期使用的下载 bearer token。App 领取任务并通过授权检查后，Hub 才为单个设备、单个 artifact 和单次用途创建短期下载会话。会话包含 artifact ID、大小、MIME、SHA-256、过期时间和最大并发。App 收到领取响应后先校验会话，再写入应用私有临时目录。

### 5.2 校验与落盘

下载流程必须是：

1. 校验 artifact ID、授权、过期时间、大小和 MIME。
2. 以临时文件接收，支持断点范围请求但不复用未知内容。
3. 流式计算 SHA-256，同时检查实际字节数不超过声明值。
4. 校验通过后原子移动到应用私有存储，并写入有限期限的元数据。
5. 校验失败、取消、空间不足或进程被终止时删除临时文件。
6. 只有完成校验并成功落盘后，App 才回报 `stored`。

APK、压缩包和图片都遵循同一校验流程；图片预览可以先生成受限缩略图，但不得因此跳过原始 artifact 的授权和摘要校验。

## 6. 本地确认

`apk.install` 的 typed operation 只负责把已校验文件提交给 App 的确认界面。用户必须在手机上看到文件名、来源、大小、哈希和有效期后确认。确认后由 Android 系统安装器处理，App 回报 `user-confirmed`、`installed` 或明确失败。

以下操作必须本地确认或直接拒绝：

- 安装或更新 APK；
- 打开外部应用；
- 访问照片、文件、位置、摄像头或麦克风；
- 修改系统设置或启用高风险辅助能力。

云端审批不能替代 Android 系统权限和现场确认。用户撤销权限、强制停止 App 或锁定设备后，相关 capability 变为 blocked/unavailable。

## 7. 后台任务与通知

- App 收到任务推送后只唤醒用户，不在后台自动执行完整任务；用户打开 App 后，Hub 才向在线设备交付待处理任务。
- 用户打开 App 后，已授权的低风险任务可自动开始。长时间下载使用 Foreground Service，并显示持续通知和可取消状态；短任务使用系统允许的工作机制。
- DSH App 不以无限期后台 Socket 作为提醒通道；后台连接由 UnifiedPush distributor 持有。App 自身状态同步使用 WorkManager 或系统允许的短任务。
- 推送只携带不可执行的任务引用和唤醒原因，不携带长期 token、调用参数、下载地址、APK 内容或主机路径。
- 推送失败、延迟、重复或点击后网络不可用时，任务仍保留在 Hub 队列；App 下次打开重新拉取并按幂等键处理。
- App 被系统回收后，恢复任务必须重新检查 artifact 会话、授权 revision、snapshot 和本地空间。
- 用户强制停止 App 后，不应自动重启；云端显示 offline，等待用户再次打开 App。

## 8. 安全与隐私

- 设备 token 存入 Android Keystore，下载会话使用短期凭据。
- UnifiedPush endpoint、Web Push public key 和 auth secret 与设备 credential 分开存放，Hub 加密保存 auth secret；日志不记录 endpoint、密钥或原始 payload。提醒使用 RFC 8291 加密。应用隐私说明列明 ntfy distributor/server、用途和实际处理的数据。
- 文件只写入应用私有存储，除非用户通过系统分享器明确导出。
- 云端不读取手机私有文件；App 只上传状态、摘要和用户明确选择的 artifact reference。
- manifest 和错误消息不得包含本地路径、其他应用名称清单、联系人、相册元数据或 token。
- 下载大小、MIME、并发、存储占用和过期时间由云端与 App 双重检查。
- 设备离线、凭据撤销、下载会话过期和校验失败都必须 fail-closed。

## 9. 与 Hub 的交互

### 9.1 能力报告

Hub 的设备目录保存 Android 平台、App/adapter 版本和 artifact/preview/confirmation capability snapshot。App 使用 HTTPS API 更新这些信息，不建立常驻的 Hub WebSocket peer。UnifiedPush endpoint 有效只表示 Hub 可尝试经 distributor 提醒，不表示 DSH App 在线或 capability ready；设备离线时，Hub 把任务入队并请求提醒。

### 9.2 Typed invocation

Hub 发送的 invocation 必须包含 task/step、provider、capability/operation 版本、snapshot、授权 revision、过期时间、幂等键和结构化输入。App 在接受前重新检查：

- 当前登录用户和设备绑定；
- 下载会话是否属于当前 device/artifact；
- 版本、大小、MIME 和可用空间；
- 本地权限、通知状态和用户确认要求。

不满足条件时，App 回报结构化失败，不启动下载或安装动作。

## 10. 实施阶段

### 阶段 A：App 注册和在线状态

- 实现一次性注册、Keystore 凭据、前台 HTTPS inbox 和应用级通知页面。
- 实现 `mobile.environment`、注销、UnifiedPush distributor 发现、endpoint 注册/轮换/撤销和手动打开 App 后领取待办。

### 阶段 B：Artifact 接收

- 实现 Hub 持久待办、推送提醒、打开 App 后幂等领取、一次性下载会话、断点下载、哈希/大小/MIME 校验、私有存储和回执。
- 用 APK 和图片分别完成前台在线、App 休眠、推送失败/延迟/重复、用户未打开、任务过期、空间不足和校验失败场景验收。

### 阶段 C：本地确认

- 实现通知偏好、聚合待办、下载历史、APK 安装确认和系统安装器交接。
- 验收 App 被回收、强制停止、锁屏、网络切换和权限撤销。

### 阶段 D：飞书交付闭环

- 由现有 Router/Worker 扩展点选择 artifact-file、image-preview 或 local-confirmation 表示。
- 不修改 Router 核心；通过现有 provider contract 回报手机状态和交付结果。

## 11. 验收标准

1. 手机未开放入站端口；用户打开 App 后由 App 主动认证连接 Hub，后台不要求永久 WebSocket。
2. 推送提交/到达不改变设备 online 状态、不表示任务已领取；设备离线时任务保存在 Hub，用户打开 App 后可领取未过期任务。
3. 推送失败、延迟和重复投递不丢任务、不重复产生副作用；任务领取和执行使用幂等 taskId，并重新校验授权、snapshot 和过期时间。
4. 下载失败不会留下可复用的半成品，完整校验并落盘后才回报 `stored`。
5. APK 安装必须经过手机本地确认和系统安装器，云端不能静默安装。
6. artifact 交付绑定设备、artifact、授权 revision 和过期时间，撤销后旧会话不可用。
7. App、Hub 和审计日志不泄露 token、主机绝对路径或手机私有数据；锁屏通知不泄露敏感任务内容。
8. ntfy 自托管 FCM-free 分发、常驻连接通知、distributor 后台限制/强停、通知关闭、断网恢复、DSH App 进程未启动、空间不足和授权撤销都在目标小米手机上验收。

## Dev Note

代码已加入 UnifiedPush connector service、Hub endpoint 注册 API 和 Web Push sender；尚未完成 Android flavor 编译、ntfy 配置与目标手机验收。首期采用“Hub 持久待办 + ntfy distributor 后台连接 + DSH App 本地通知 + 用户点开后领取”。自托管 FCM-free 模式会显示 ntfy 的常驻连接通知，且强制停止或小米系统回收 distributor 后无法保证即时提醒。无需 MiPush 凭据或小米商店上架；部署前需设置 ntfy HTTPS 地址、VAPID key、注册加密密钥及目标设备后台设置。

## 调研来源

推送行为与厂商限制核对日期：2026-11-25。抖音公开订阅消息用于参考“站内通知/系统 Push/点击深链”和用户订阅、频次管理，不据此推断其内部推送服务实现。小红书公开的服务端消息推送文档描述的是平台向开发者 webhook 发事件，方向不同于 App 端 Push。小米开发者后台当前账号没有 MiPush 推送/审核权限；未上架应用也存在推送资格限制，因此改为评估 UnifiedPush。

- [Android：Doze 与 App Standby 推送建议](https://developer.android.com/training/monitoring-device-state/doze-standby)
- [Android：后台执行限制](https://developer.android.com/about/versions/oreo/background)
- [UnifiedPush：Android 开发入门](https://unifiedpush.org/developers/intro/)
- [UnifiedPush：Android 分发器和自托管方案](https://back.unifiedpush.org/users/distributors/)
- [ntfy：FCM 与前台服务说明](https://github.com/binwiederhier/ntfy/blob/main/docs/config.md#firebase-fcm)
- [ntfy Android 开源客户端](https://github.com/binwiederhier/ntfy-android)
- [Gotify Android：后台连接服务参考](https://github.com/gotify/android)
- [小米：未上架应用推送权限说明](https://dev.mi.com/xiaomihyperos/documentation/detail?pId=2057)
- [抖音：小程序订阅消息能力](https://partner.open-douyin.com/docs/resource/zh-CN/mini-app/open-capacity/operation/private-account/subscription-message/subscribe-message)
- [抖音：订阅消息能力接入说明](https://developer.open-douyin.com/forum/bulletin/post/664c52a3ff9915a2253ce875)
- [抖音隐私政策：通知设置与营销信息](https://lf3-cdn-tos.draftstatic.com/obj/ies-hotsoon-draft/douyin_agreement/380006f8-6557-4965-b545-33a97625d9f5.html)
- [小红书：服务端消息推送](https://miniapp.xiaohongshu.com/doc/DC469488)
