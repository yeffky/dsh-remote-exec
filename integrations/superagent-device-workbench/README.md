# Superagent 执行设备工作台客户端补丁

此补丁把执行设备与能力工作台的 Superagent 客户端实现保存在 `dsh-remote-exec` 仓库中，便于和 Hub 端设备状态、能力 API 一起审阅与追踪。

补丁包含执行设备数据契约、Superagent 设备状态 API 接入，以及双语客户端页面。设备卡片展示连接状态、握手、最近心跳、协议、平台、Shell 资格和沙箱；能力清单与设备列表并列，选择能力后在独立弹窗查看 manifest 和操作信息。弹窗不重复显示连接状态，页面只读。

## 应用到 Superagent 源码树

在 Superagent 仓库根目录执行：

```sh
git apply --check /path/to/dsh-remote-exec/integrations/superagent-device-workbench/superagent-device-workbench.patch
git apply /path/to/dsh-remote-exec/integrations/superagent-device-workbench/superagent-device-workbench.patch
```

补丁基于本地 Superagent 原型克隆 `8c32a9d` 的源码布局；应用前请先确认目标源码树和补丁上下文一致。
