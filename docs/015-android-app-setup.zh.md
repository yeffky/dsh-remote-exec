# Android App 安装与配置

Android 模块位于 `android/`。App 前台通过 HTTPS 访问 Hub 的待办与 artifact API，不提供 Shell。目标后台提醒方案采用 UnifiedPush connector 与 ntfy distributor；本方案不使用 Xiaomi MiPush，不要求小米推送权限或小米商店上架。

## 当前实现状态

本机 Android SDK 位于 `C:\Users\zjk\AppData\Local\Android\Sdk`。`preview` 变体用于前台 inbox 开发；`unifiedpush` 变体包含官方 Android connector。要启用注册，在 `android/local.properties` 设置 `unifiedpush.vapidPublicKey`；留空时仍可构建，但 App 会提示推送未配置。旧 MiPush 客户端源码和 SDK flavor 已从 Android 构建中移除。Hub 注册 API 和 App receiver 已接入源码；完成云端配置和真机验收前，不承诺 App 关闭后的提醒可用。

## 目标部署方式

1. 在云端可访问的 HTTPS 地址部署并保护 ntfy server，配置认证和私有 topic。Hub 只向目标设备的 UnifiedPush endpoint 发送加密提醒。
2. 在小米手机安装 ntfy Android 的 F-Droid 构建，并将它配置为 DSH App 选择的 UnifiedPush distributor，使用自托管 ntfy server。ntfy 的 Google Play 构建使用 FCM，不符合本方案的 FCM-free 目标。[ntfy 隐私说明](https://github.com/binwiederhier/ntfy/blob/main/docs/privacy.md)
3. 在小米系统设置中允许 ntfy 后台联网和自启动，并关闭其电池优化限制。自托管、FCM-free 模式需要 ntfy 以 Foreground Service 维持连接，因此系统会显示持续的连接通知。
4. DSH App 配对后向 distributor 注册并把 endpoint、公钥和 auth secret 注册到 Hub。Hub 发送的提醒仅包含加密的提醒类别和不透明交付引用。
5. DSH App 的 receiver 收到提醒后只显示本地通知。用户点击通知后，App 重新通过 HTTPS 鉴权并刷新 inbox；通知本身不领取任务或下载文件。

Hub 的 `delivery.unifiedPush` 配置需要 `serverUrl`、`subject`、`vapidPublicKey`、`vapidPrivateKey` 和独立的 `atRestKey`。`serverUrl` 使用自托管 ntfy 的 HTTPS origin；push host 解析到私有地址时，须将该确切 IP 加入 `allowedPrivateAddresses`。设备 endpoint 与 auth secret 写入交付目录内的加密注册文件。不得提交 VAPID 私钥、at-rest key 或真实 ntfy 凭据。

将 VAPID 公钥同时配置到 Hub 和 `android/local.properties` 的 `unifiedpush.vapidPublicKey`；私钥只配置在 Hub。生成 32 字节 at-rest key 并单独保管。UnifiedPush 构建需解析官方 connector 依赖；`preview` flavor 不启用推送。

## 后台限制

UnifiedPush 将后台连接放在 ntfy distributor，不要求 DSH App 自己保持 WebSocket，但这不等于无后台常驻组件。Android 或小米系统可能延迟或停止 ntfy；用户强制停止 ntfy/DSH App、关闭通知或手机断网时，提醒可能无法到达。Hub 保留未过期待办，用户下次打开 DSH App 后仍可刷新领取。

Android 版本低于 13 时不请求 `POST_NOTIFICATIONS` 运行时权限；用户仍可在系统通知设置中关闭通知。通知关闭不能影响 App 内 inbox。

## 验收

- 在目标小米手机上，确认 DSH App 进程退出但 ntfy distributor 正常运行时，系统通知可以出现；点开通知后 App 重新鉴权并读取最新 inbox。
- 确认通知内容不包含 artifact 内容、下载授权、任务指令、文件名或长期凭据。
- 分别测试 ntfy 停止、强制停止、关闭通知、断网恢复和小米电池/自启动限制；这些情况不得删除 Hub 中的待办。
- 当前 Android 预览版构建命令：`cd D:\Project\dsh-remote-exec\android; .\gradlew.bat --offline assemblePreviewDebug`。启用提醒后使用 `assembleUnifiedpushDebug`；目标小米设备上的 distributor 选择、注册、关闭 DSH App 后提醒和点开刷新 inbox 验收仍未完成。

## 参考

- [UnifiedPush Android 开发入门](https://unifiedpush.org/developers/intro/)
- [UnifiedPush 分发器与自托管方案](https://back.unifiedpush.org/users/distributors/)
- [ntfy Android 的 FCM 与前台服务说明](https://github.com/binwiederhier/ntfy/blob/main/docs/config.md#firebase-fcm)
- [ntfy Android 客户端](https://github.com/binwiederhier/ntfy-android)
- [Android 后台服务说明](https://developer.android.com/develop/background-work/services)
