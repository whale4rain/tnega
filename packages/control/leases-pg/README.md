# `@tnega/leases-pg`

`ctx.leases` 的 Postgres **Provider**。两张表：`lease_node`（节点：id、内部地址、角色、心跳、draining）与 `lease`（`key` 主键、`node_id`、`epoch`、`until`，按 `node_id` 与 `until` 建索引）。

- 认领是一条语句：`insert … on conflict (key) do update … where lease.until < now() or lease.node_id = excluded.node_id`，两个节点不会同时赢。同一节点在租约有效时保持 epoch，其他情况 epoch 加一。
- 过期按 Postgres 的 `now()` 判断；节点只在自己的单调时钟上算截止时刻（`monotonic`，测试可注入）。
- 租约行只过期、不删除，所以一个 key 的 epoch 只增不减；节点离开（插件 dispose）时把自己的租约置为过期并删掉节点行，别的节点可以立刻接手。心跳默认每 5 秒；30 秒没有心跳的节点不再列出，更久之后由别的节点删行。
