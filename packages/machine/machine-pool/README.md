# `@tnega/machine-pool`

`ctx.machinePool`：服务器上的 box，每个账号每个工作区一个。一次 run 要在 box 里工作时向池子要一个租约（`acquire`），结束时 `release`。

- **启动。** 池子经 `ctx.machines`（composition 层挑的 Provider）启动或恢复 box，为这次启动用 `ctx.accounts.createDevice` 发一个新的 daemon token，然后在 `ctx.daemons` 里等 daemon 连回来，把链接交给 run。daemon 在超时内没连上，box 被停掉、token 被撤销，`acquire` 以 `DAEMON_TIMEOUT` 失败。
- **一次性 token。** 从 checkpoint 恢复的 box 带着它原来的 token 连回来；新 box 带新 token。哪个连上就留哪个，另一个撤销，所以一个 box 任何时候只有一个有效 token；停掉 box 时撤销它。egress proxy 的 token 也一样。
- **空闲暂停与回收。** 最后一个租约结束后 `idlePauseMs`（默认 10 分钟）暂停 box；`reclaimAfterMs`（默认 7 天）没用过的 box 被停掉、行删掉（gVisor 挂的是成员自己的文件夹，文件夹保留）。
- **两份预算（S3，§3.2）。** 等模型的 box 几乎不用 CPU，只占内存，所以一台主机分两份算：
  - **内存（硬）**：`memoryBudgetMb` 给了时，主机上在跑与启动中的 box 的内存上限（`resources.memoryMb`，默认 768 MiB，记在 `machine.memory_mb`）加上新 box 必须放得下；
  - **数量**：`maxRunning` 是另加的上限；两者都没给时默认 3 个，和以前一样。
  - 放不下时先暂停最久没用的空闲 box，直到放得下；剩下的都在忙就以 `POOL_FULL` 拒绝，说明是哪份预算满了。
  - **活跃槽位（软）**：`activeSlots`（默认 CPU 数）个 box 可以同时跑工具调用。干活的 daemon 调用（文件、命令、HTTP、`service/call`）先等一个槽位，而不是失败；打开流、起后台进程、杀进程不占槽位。等待时间记进计量（`metrics().slotWait`）。槽位目前按节点计；跨节点按主机计放在 G5 的 `box_host`。
- **egress。** 给了 `egress` 时池子自己起 egress proxy，按 token 的 SHA-256 查每个 box 的策略：默认的包仓库与 GitHub，加上工作区 `.tnega/environment.toml` 里允许的主机。
- **每个 Project thread 一个 box（M4）。** `acquire` 的 `scope` 选工作区的哪一个 box：`''` 是人自己的 run，`thread:<id>` 是一个 Project thread；表的唯一键是 `(account_id, workspace, scope)`。`leasedLink` 给 thread 的 Agent 一个跨租约的链接：有调用时持有租约，空闲 `idleMs`（默认 60 秒）后放手，box 随后按 `idlePauseMs` 暂停；下一次调用重新拿租约，暂停的 box 恢复，换了连接就用新连接，通知监听跟着搬过去，旧连接关闭时 `onClose` 监听会听到（让暂停时的流结束而不是挂着）。`stopScope` 停掉一个 thread 的 box（Project 删除时）。
- **多个节点共用（G2，见 `docs/plans/v2-gateway-and-box-scheduling.md` §2.7）。** 原来只在一个进程内存里的状态搬进 Postgres，几个服务器进程可以共用一个池子：
  - 每个租约是 `machine_lease` 的一行，由持有它的节点每 `leaseTtlMs / 3` 续期（默认 TTL 30 秒）；box 有活着的租约行就是忙的，不论在哪个节点。死掉的节点的行过期后不再算数。
  - 暂停先锁住 `machine` 行，再用第二条语句（锁后的新快照）确认没有活着的租约，然后记下 `pausing_until` 并提交；Provider 的暂停调用不占数据库连接。新租约在同一行的锁下插入，看到 `pausing_until` 就等暂停结束再恢复 box，所以 box 不会在租约下被暂停。
  - 节点先确认拥有 box，才写租约行或空闲时钟；启动失败时放开它没在跑的 box。`stop` 也要求拥有。腾位置时跳过暂停不了的空闲 box（别的节点拥有），换下一个。服务器停下时，它的租约行删掉，没人持有的 box 从此刻开始算空闲。
  - 空闲时钟是 `machine.idle_since`（最后一个租约结束的时间）。本节点的定时器到点就去暂停；另有每 `idleSweepMs`（默认 30 秒）一次的扫描，也会暂停其他节点放手（或死掉）后空闲的 box。
  - 每台主机的上限在 `box_host` 行的锁下计数并占位（`machine.host`、启动中的 `starting_until`），两个节点不会同时拿到最后一个位置。`host` 默认是主机名。
  - 有 `ctx.leases` 时，只有拥有 box 键（`box:<账号>/<工作区>/<scope>`）的节点能启动、暂停或停止这个 box；别的节点要它时 `acquire` 以 `BOX_ELSEWHERE` 失败（G3 会把请求转给拥有者）。box 暂停或停掉后放开这个键。
  - egress 策略仍在内存里，按 token 哈希从行里恢复；搬到 `box_egress` 与内部接口是 G5 的事。
- **打盹（S4，§3.5）。** 一个在跑的 box 最后一个 daemon 调用结束 `dozeAfterMs`（默认 1 秒）后，若没有调用在跑、没有后台进程或打开的流（`MeteredLink` 记着这些 hold），就冻结它（Provider 的 `freeze`，gVisor 是 `runsc pause`，约 10 毫秒）；下一个调用先解冻（`thaw`）再发出。冻结前先发 `$/doze`，daemon 不把冻结的时间当成断线；解冻后先发一次心跳。只冻结宣布了 `capabilities.doze` 的 daemon 与有 `freeze` / `thaw` 的 Provider（E2B 没有，不打盹）。冻结与解冻带上 box 键租约的 epoch，Provider 拒绝更旧的 epoch。暂停（checkpoint）前先等打盹结束；服务器重启时冻结着的 box 会被解冻。冻结与解冻的耗时记进计量（`freeze` / `thaw`）。
- **计量（S1，见 `docs/plans/v2-gateway-and-box-scheduling.md` §3.6）。** `pool.meter`（`BoxMeter`）记下每个 box 处在哪一段：`tool`（租约上有一个 daemon 调用在跑）、`wait`（有租约、没有调用：Agent 在等模型或人）、`idle`（在跑、没有租约）、`paused`、`cold`，以及每次启动、恢复、暂停、停止花了多久（从问 Provider 到 daemon 连上或 box 没了）。租约给出的链接包一层 `MeteredLink` 来数调用；每个底层链接只包一次，所以 `LeasedLink` 按身份比较链接照旧可用。`pool.metrics()` 给出各段累计、各类切换的 p50 / p95 与 duty cycle（`tool` 占运行时间的比例）；每分钟（`metricsFlushMs`）与 dispose 时写入 `box_phase`（每个 box 每分钟一行，保留 30 天）与 `box_transition`（保留 7 天）。计量不改变池子的任何行为。
- **持久化。** `machine`（账号、工作区、Provider 的句柄、状态、spec 哈希、当前 daemon 设备、egress token 的哈希）与 `machine_session`（哪些 Session 用过这个 box）两张表，和账号在同一个 Postgres。服务器重启后从表里恢复 egress 策略，box 里的 daemon 自己重连。

测试：`test/machine-pool.test.ts` 用一个假的 Provider（启动后 daemon 立刻拨回）和 PGlite：复用、空闲暂停后带旧 token 恢复、数量上限、daemon 没连上、回收、egress 策略、每个 thread 一个 box、`leasedLink` 空闲后让 box 暂停并在下一次调用时恢复、计量的各段时间、切换与写库，以及第二个节点不会暂停忙的 box、死节点的租约过期后 box 被当作空闲暂停、主机上限跨节点计数、只有拥有者能启动或暂停。真机验收在 `packages/runtime/test/boxes.e2e.test.ts`。
