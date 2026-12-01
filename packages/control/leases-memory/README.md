# `@tnega/leases-memory`

`ctx.leases` 的内存 **Provider**：单进程（`--role all`、没有 Postgres 的本地模式）与测试。多个服务共享一个 `MemoryLeaseBoard` 时就像同一存储上的多个节点；`now` 是存储的时钟，`monotonic` 是节点自己的时钟，测试都可以注入。语义与 `@tnega/leases-pg` 相同，通过同一份契约测试。
