# 为任务级 typed operation 增加预授权

## Why

后台 Superagent 任务无法完成交互式审批。当前 operation 即使已匹配 `always` environment grant，manifest 的 `user` 标记仍会再次要求人工确认。

## What Changes

- 支持在任务级 `always` environment grant 中列出预授权的 operation ID 和版本。
- 仅对精确匹配的 operation 取消第二次逐次审批。
- 保留普通 capability 授权、设备本地审批、执行限制和审计。

## Scope

只改造 dsh-remote-exec Hub 的 typed capability 授权和配置解析，并同步 OpenSpec 与使用说明。Superagent 核心逻辑、生产部署和生产授权数据不在本次改动内。
