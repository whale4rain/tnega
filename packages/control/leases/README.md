# `@tnega/leases`

租约缝的 **Service Definition**：拥有 `ctx.leases`（设计见 `docs/plans/v2-gateway-and-box-scheduling.md` §2.3）。

- **Key** 是同一时刻只能有一个主人的一件事：一个 box（`leaseKeys.box`）、一个人的 daemon（`device:`）、一个 Project 协调者（`project:`）、一个常驻监听（`source:`）。主人是一个 **node**：一个 `tnega server` 进程，带角色（`gateway` / `agent` / `all`）与内部地址。
- **过期只按存储的时钟判断。** 认领或续租返回授予的 TTL，节点在自己的单调时钟上设截止时刻（从发出请求起算，减去余量）；过了截止时刻必须停手（`valid` / `assertValid`），即使存储仍说它持有。节点与数据库之间的时钟偏差因此不会让两个节点同时动手。
- **每个新主人的 epoch 更高**（fencing token）。要紧的写入都带上它，低 epoch 被拒绝。同一节点再次认领或续租保持 epoch；过期后的续租失败，即使没人接手——重新认领，拿新 epoch。
- `hold(key, run)`：集群里只跑一份的单例（Slack Socket Mode、IMAP IDLE 等）。赢得租约时启动 `run`，失去租约或停止时 signal 中止，之后继续尝试夺回。

Provider：`@tnega/leases-pg`（服务器，Postgres）、`@tnega/leases-memory`（单进程、测试）。Provider 的挑选在 `packages/runtime`。所有 Provider 都要过 `test/contract.ts` 的契约测试。
