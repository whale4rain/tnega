# `@tnega/gateway`

服务器的公网边缘（`docs/plans/v2-gateway-and-box-scheduling.md` §2.1、§2.4）：`tnega server start --role gateway`。

- **在边缘检查。** 非公开的 API 请求必须带有效的客户端 token（否则 401；daemon token 403），用的是只读的 `ctx.accounts`。
- **转发。** 需要主人的请求（`@tnega/gateway-routing` 的 `ownerKey`）发给持有 key 的节点；没人持有就发给 rendezvous hash 选中的节点，由它认领。其余请求随机发给一个可服务的节点。经私有网络的 mTLS（`@tnega/mtls`），把登录的人放进 `x-tnega-principal`，并去掉调用方自带的那份。
- **重试一次。** 节点回 421 时改问它点名的主人；节点拒绝连接（已停）时改问 key 现在该去的节点。连接已建立后的失败不重试（请求可能已经执行）。请求体先读完（上限 64 MiB），这样 421 能重发。
- **自己什么都不答。** 不跑 Agent、不持有模型 key、主密钥或会话内容；数据库登录只读路由与 token 表（`packages/runtime` 的 `provisionGatewayRole`）。
- 还没有：daemon WebSocket 的转接（§2.6，现在回 501）和事件流断开后的 `Last-Event-ID` 修复（§2.5）。

挂载与 Provider 的挑选在 `packages/runtime` 的 `gatewayCapability`；进程入口是 `@tnega/host` 的 `startGatewayServer`。
