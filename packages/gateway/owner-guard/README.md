# `@tnega/owner-guard`

agent 节点上的主人检查（`docs/plans/v2-gateway-and-box-scheduling.md` §2.4 第 3、4 步）。挂在登录之后：每个关于工作区的请求，节点先认领它的 key（`ctx.leases`），认领不到就回 `421` 并在 `x-tnega-owner` 里写出主人，网关改问那个节点。两个网关同时把一个 key 放到两个节点上也无害：只有一个认领会赢。

- 请求开着时（一次 run 的事件流、Workbench 调用）key 一直续租；最后一个请求结束后再保留 `idleMs`（默认 5 分钟），然后放手，安静的工作区可以搬到别的节点。
- `ctx.ownedKeys`：此刻持有的 key；`onLost` 报告续租失败或过了本地截止时刻而失去的 key，供节点丢掉为它保留的东西。
- 由 `packages/runtime` 的 `agentNodeCapability` 挂载，只在 `tnega server start --role agent` 时打开。
