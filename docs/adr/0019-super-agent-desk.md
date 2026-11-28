# 0019 Super-agent：每个账号一张 Desk，领域模型借 dsh-superagent，跑在 v2 server 上

> 状态：提案
> 取代关系：无（细化 2026-11-17 的 super-agent 方案页里的 S0–S5）
> 当前实现：尚未实现；设计与分阶段计划见 `docs/plans/super-agent-backend.md`

日期：2026-11-28

## 背景

tnega 只在有人输入时工作。负责人要的 super-agent 是：一直在线、能听见 GitHub / Slack / 飞书 / 邮件里发生的事、按写下来的规则决定接什么活、每件活在自己的 box 里做、在别人提问的地方回答、只在一个地方问你。界面已由 relations 画布确定（2026-11-20）：和 tnega 的一条连续对话 + 一组并行的 Work，「谁该接球」决定排序。

`deepseek-ai/dsh-superagent-prototype`（MIT，研究原型）有一套成熟的领域模型（Source → Trigger → Thread → Eval → Ticket + Mandate → Assignment → Channel，Subscription 只做路由），但它自己列出没解决的问题：执行没有隔离、凭据在宿主上、只能单进程、没有长期记忆。这四件正是 v2（box、egress proxy、Postgres、Project 记忆）已经做好的。

## 决策

- **一个账号一张 Desk**（负责人 2026-11-28 确认）**。** Desk 是 `kind: 'desk'` 的 Project：协调者就是你对话的 tnega，主时间线就是那条连续对话。不新建容器。普通 Project 保持原样。
- **领域模型照搬 dsh，只改撞名的词。** Trigger → **Signal**，dsh 的 Thread → **Topic**（tnega 的 Thread 是 Agent），Channel → **Reply path**，Ticket → **Work**（`CONTEXT.md` 规定 Thread 是身份不是任务），Subscription → **Follow**。规则不改：Gate 是代码且先于模型；每个 Topic 同时只有一个 Assessment，期间到的 Signal 并入下一批；Mandate 不可变，扩大范围就是新 Work；只有 Follow 做路由；Policy 变更以通知送达、不取消在跑的 Work；先存后做；同一 Work 对同一 Topic 的回复按序发出。
- **执行者是 Project Thread。** 一次 Assignment = 一个带 Mandate 的 Thread，在自己的 box 里、用自己的 clone（M4/M5）；输入经 Box 投递，`delivered` / `acked` 就是 dsh 的「已送达」「已读」。Assignment 开始时向 Thread 的 Session 写一条 durable `work/mandate`，重放能说明它为什么能做、能做到哪。
- **只在 server 上，Postgres。** 每条命令一个事务，先设 `lock_timeout` 再拿阻塞的 `pg_advisory_xact_lock(hashtextextended(desk_id, 0))`，同一 Desk 的命令跨实例排队执行，超时按可重试错误处理；所有表都带 `desk_id`，平台上的名字只在一张 Desk 内唯一。外部动作写进同事务的 `desk_effect`，再按相同 kind + key 转给 `ctx.effects` 后删除（`enqueue` 保留第一条，重复转发无害；启动时和每轮控制循环都会补转）。Webhook 入口无状态，每个 Source 实例有自己的不透明 `/hooks/<hook_id>` 和签名密钥；长连接监听（Slack Socket Mode、飞书 websocket、IMAP IDLE）每个 Source 实例经网关的 `ctx.leases`（`source:<id>`，PR #107）只在一个节点上跑。
- **身份只在各自 Source 里有权限。** 允许名单、bot 名单、准入表都用该 Source 自己的身份。为了画布的「people, not accounts」加一个只用于显示和提示词的 **Contact**，Gate 永远不读它。
- **包放在 `packages/desk/`，一包一角色**（ADR 0006），由 `packages/runtime` 的 `deskCapability` 在有 Postgres 和登录的 server 上挂载。

## 后果

- 本机模式不受影响。以后可以用 PGlite 做「应用开着时才轮询」的本机 Desk，代码相同。
- 新增一组表（`desk_*`），只向前迁移；Signal、处置、决定保留 180 天，结束的 Work 保留一年。
- `run.wake` 增加 `source: 'desk'`；`project-pr-state` 在 Desk 上被 GitHub Signal 取代。
- 协调者只做路由，用轻模型；成本由 Gate（多数流量到不了模型）和每日上限兜底，在 SA4 的 Observe 周里实测。
